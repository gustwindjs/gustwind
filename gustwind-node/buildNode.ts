import * as path from "node:path";
import { mkdir, readdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import {
  applyPlugins,
  cleanUpPlugins,
  failPlugins,
  createSend,
  finishPlugins,
  importPlugins,
  preparePlugins,
} from "../gustwind-utilities/plugins.ts";
import {
  initLoadApi as initNodeLoadApi,
  stopModuleBundler,
} from "../load-adapters/node.ts";
import { createBuildBenchmark } from "../utilities/buildBenchmark.ts";
import { fingerprint } from "../utilities/buildCache.ts";
import type { validateHtmlDirectory } from "../utilities/htmlValidation.ts";
import {
  CACHE_MANIFEST_PATH,
  clearIncrementalBuildCache,
  hashDependencyTasks,
  hashNormalizedDependencyTasks,
  hashRouteFingerprint,
  normalizeDependencyTasks,
  packageDependencyTasks,
  readIncrementalBuildCache,
  removeDeletedRouteOutputs,
  prepareIncrementalBuildCacheArchive,
  withDependencyCache,
  writeIncrementalBuildCache,
} from "../utilities/incrementalBuildCache.ts";
import { isDebugEnabled } from "../utilities/runtime.ts";
import { runWithTaskLog } from "../utilities/taskLogContext.ts";
import { withModuleSources } from "../utilities/moduleSource.ts";
import { drainAll, runWithConcurrency } from "../utilities/concurrency.ts";
import type {
  BuildDiagnostics,
  MatchRoute,
  PluginOptions,
  Route,
  WorkerTasks,
} from "../types.ts";
import type { BuildBenchmark } from "../utilities/buildBenchmark.ts";
import type { ComponentDependencyGraph } from "../utilities/componentDependencyGraph.ts";
import type {
  DependencyTask,
  IncrementalBuildCache,
  IncrementalBuildRouteCacheEntry,
} from "../utilities/incrementalBuildCache.ts";
import {
  acquireBuildLock,
  getDefaultRouteConcurrency,
  removeOutputDirectoryContents,
} from "./buildOutput.ts";
import { runTaskQueue, writeRenderedPage } from "./buildRenderOutput.ts";
import { createIndexCache } from "./indexCache.ts";
import { createAssetCopier } from "./copyAssets.ts";
import { generatedAssets, withGeneratedAssets } from "../utilities/generatedAssets.ts";
import { hasNoindexRobotsMeta } from "../utilities/robots.ts";
import {
  restoreRouteBuildFromCache,
  updateRouteBuildCache,
} from "./buildRouteCache.ts";

const DEBUG = isDebugEnabled();
type BuildNodeResult = {
  setupTimingsMs?: Record<string, number>;
  benchmark?: BuildBenchmark;
  cacheFrom?: string;
  cacheHits?: number;
  routesBuilt?: number;
  validation?: Awaited<ReturnType<typeof validateHtmlDirectory>>;
};
type BuildProgressEvent = {
  cacheHits: number;
  completedRoutes: number;
  routesBuilt: number;
  status: "rebuilt" | "reused";
  totalRoutes: number;
  url: string;
};

type RendererDependencyInfo = {
  componentGraph: ComponentDependencyGraph;
  globalDependencyTasks: DependencyTask[];
};
type BuildTask = Extract<WorkerTasks[number], { type: "build" }>;
type BuildPlugins = Awaited<ReturnType<typeof importPlugins>>["plugins"];
type BuildNodeOptions = {
  clean?: boolean;
  bundlePlugins?: boolean;
  cacheArchive?: boolean;
  cwd: string;
  outputDirectory: string;
  pluginDefinitions: PluginOptions[];
  validateOutput?: boolean;
  collectBenchmark?: boolean;
  incremental?: boolean;
  cacheFrom?: string;
  onProgress?: (event: BuildProgressEvent) => void;
  routeConcurrency?: number;
  memoizeDataSources?: boolean;
};
type NormalizedBuildNodeOptions = Required<
  Pick<
    BuildNodeOptions,
    "collectBenchmark" | "incremental" | "memoizeDataSources" | "routeConcurrency"
  >
> &
  Omit<
    BuildNodeOptions,
    "collectBenchmark" | "incremental" | "memoizeDataSources" | "routeConcurrency"
  > & {
    cacheFrom: string;
    validateOutput: boolean;
  };
type BuildNodeRunConfig = NormalizedBuildNodeOptions & {
  localCache?: Awaited<ReturnType<typeof readIncrementalBuildCache>>;
  indexCache?: ReturnType<typeof createIndexCache>;
  pluginFingerprint: string | null;
  preservesCurrentOutput: boolean;
  previousCache?: Awaited<ReturnType<typeof readIncrementalBuildCache>>;
};
type BuildInputs = Awaited<ReturnType<typeof loadBuildInputs>>;
type RunBuildTasksOptions = {
  pluginFingerprint: string | null;
  routeOutputs: Map<string, boolean | undefined>;
  benchmark?: ReturnType<typeof createBuildBenchmark>;
  buildDiagnostics?: BuildDiagnostics;
  cwd: string;
  outputDirectory: string;
  incrementalCache?: IncrementalBuildCache;
  incrementalCacheSource?: NonNullable<
    Awaited<ReturnType<typeof readIncrementalBuildCache>>
  >["source"];
  incrementalCacheEnabled: boolean;
  nextIncrementalCacheRoutes: Record<string, IncrementalBuildRouteCacheEntry>;
  globalDependencyTasks?: DependencyTask[];
  rendererDependencyInfo?: RendererDependencyInfo;
  onProgress?: (event: BuildProgressEvent) => void;
  routeConcurrency: number;
  router: {
    matchRoute(
      url: string,
      buildDiagnostics?: BuildDiagnostics,
    ): Promise<Route | undefined>;
  };
  plugins: BuildPlugins;
  tasks: BuildTask[];
};
type ProcessBuildTaskOptions = Omit<
  RunBuildTasksOptions,
  "globalDependencyTasks" | "routeConcurrency" | "tasks" | "pluginFingerprint"
> & {
  expanded?: Map<string, Route>;
  routeExists?: MatchRoute["exists"];
  reuseBeforeMatch: boolean;
  globalFingerprint: string | null;
  task: BuildTask;
};
type ProcessBuildTaskResult = {
  cacheHit: boolean;
  routeBuilt: boolean;
};
type BuildRouteOutputOptions = {
  routeOutputs: Map<string, boolean | undefined>;
  tracker?: ReturnType<typeof trackRouteReads>;
  matchRoute: MatchRoute;
  cacheRoute: Route;
  benchmark?: ReturnType<typeof createBuildBenchmark>;
  buildDiagnostics?: BuildDiagnostics;
  cwd: string;
  dir: string;
  globalFingerprint: string | null;
  incrementalCacheEnabled: boolean;
  matchDependencyTasks: WorkerTasks;
  matchedRoute: Route;
  nextIncrementalCacheRoutes: Record<string, IncrementalBuildRouteCacheEntry>;
  outputDirectory: string;
  plugins: BuildPlugins;
  rendererDependencyInfo?: RendererDependencyInfo;
  url: string;
};

async function buildNode(options: BuildNodeOptions): Promise<BuildNodeResult> {
  const start = performance.now();
  const releaseBuildLock = await acquireBuildLock(path.resolve(options.cwd, options.outputDirectory));
  const locked = performance.now();
  let configured = locked;
  let started = locked;
  let result: BuildNodeResult;
  let config: BuildNodeRunConfig;
  let cleanup: number;

  try {
    // Read the manifest only after owning the output. A competing writer
    // could otherwise replace it between cache discovery and lock acquisition.
    config = await createBuildNodeRunConfig(options);
    configured = performance.now();
    const run = () => {
      started = performance.now();
      const active: ActivePlugins = { plugins: [], routes: {} };
      return runNodeBuild(config, active).catch((error) =>
        failPlugins(active.plugins, error, active.routes)
      );
    };
    result = config.indexCache
      ? await withDependencyCache(
        () => withGeneratedAssets(config.indexCache!, run),
        config.indexCache.digests, config.indexCache.forTasks(),
        config.indexCache?.rememberOutput,
      )
      : await withModuleSources(run);
  } finally {
    cleanup = performance.now();
    await releaseBuildLock();
    await stopModuleBundler();
  }
  if (config.collectBenchmark) {
    result.setupTimingsMs = {
      configurationAndCacheDiscovery: configured - locked,
      outputLock: locked - start,
      privateIndex: started - configured,
      cleanup: performance.now() - cleanup,
    };
  }
  return result;
}

async function createBuildNodeRunConfig(
  options: BuildNodeOptions,
): Promise<BuildNodeRunConfig> {
  const collectBenchmark = shouldCollectBenchmark(options);
  const requested = shouldUseIncrementalBuild(options, collectBenchmark);
  const pluginFingerprint = requested ? fingerprintPlugins(options.pluginDefinitions) : null;
  const incremental = requested && pluginFingerprint !== null;
  const cacheFrom = options.cacheFrom ?? options.outputDirectory;
  const previousCache = options.clean ? undefined : await readPreviousBuildCache(
    options.cwd,
    cacheFrom,
    incremental,
  );

  const outputDirectory = path.resolve(options.cwd, options.outputDirectory);
  const explicitClean = options.clean || options.incremental === false;
  const localCache = explicitClean ? undefined
    : preservesCurrentOutput(previousCache, options.cwd, options.outputDirectory)
    ? previousCache
    : !incremental || path.resolve(options.cwd, cacheFrom) !== outputDirectory
    ? await readIncrementalBuildCache(options.cwd, outputDirectory)
    : undefined;
  if (!explicitClean && !localCache &&
    (await readdir(outputDirectory)).some((name) => name !== ".gustwind")) {
    throw new Error(
      `Refusing to clear nonempty output directory ${outputDirectory} without a usable local cache. ` +
      "Back up any files you need, then use --clean (buildNode: clean: true) or choose an empty output directory.",
    );
  }
  return {
    ...options,
    localCache,
    outputDirectory,
    indexCache: incremental ? createIndexCache(options.cwd, outputDirectory) : undefined,
    pluginFingerprint,
    cacheFrom,
    collectBenchmark,
    incremental,
    previousCache,
    preservesCurrentOutput: preservesCurrentOutput(
      previousCache,
      options.cwd,
      options.outputDirectory,
    ),
    routeConcurrency: options.routeConcurrency ?? getDefaultRouteConcurrency(),
    memoizeDataSources: options.memoizeDataSources ?? false,
    validateOutput: options.validateOutput ?? false,
  };
}

// Preserve plugin and array order. Only plain JSON configuration can be
// compared reliably across processes; never persist raw plugin options.
function fingerprintPlugins(definitions: PluginOptions[]) {
  if (definitions.some(({ module }) => module)) return null;
  function canonical(value: unknown): unknown {
    if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))) return value;
    if (value === undefined) return ["undefined"];
    if (Array.isArray(value)) return ["array", Array.from(value, canonical)];
    if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
      !Object.getOwnPropertySymbols(value).length) {
      return Object.fromEntries(Object.keys(value).sort().map((key) =>
        [key, canonical((value as Record<string, unknown>)[key])]
      ));
    }
    throw new TypeError("Non-JSON plugin configuration");
  }
  try {
    return fingerprint(JSON.stringify(definitions.map(({ path, parallelInit, options }) =>
      [path, parallelInit === true, canonical(options ?? {})]
    )));
  } catch {
    return null;
  }
}

function shouldCollectBenchmark(options: BuildNodeOptions) {
  return options.collectBenchmark ?? false;
}

function shouldUseIncrementalBuild(
  options: BuildNodeOptions,
  collectBenchmark: boolean,
) {
  return options.incremental ?? !collectBenchmark;
}

async function readPreviousBuildCache(
  cwd: string,
  cacheFrom: string,
  incremental: boolean,
) {
  return incremental
    ? await readIncrementalBuildCache(cwd, cacheFrom)
    : undefined;
}

function preservesCurrentOutput(
  previousCache: Awaited<ReturnType<typeof readIncrementalBuildCache>>,
  cwd: string,
  outputDirectory: string,
) {
  return (
    previousCache?.source.kind === "filesystem" &&
    path.resolve(previousCache.source.rootDirectory) ===
      path.resolve(cwd, outputDirectory)
  );
}

type ActivePlugins = { plugins: BuildPlugins; routes: Record<string, Route> };

async function runNodeBuild(
  config: BuildNodeRunConfig,
  active: ActivePlugins,
): Promise<BuildNodeResult> {
  const benchmark = await prepareNodeBuild(config);
  const buildDiagnostics = createBuildDiagnostics(config, benchmark);
  const buildInputs = await loadBuildInputs(config, active, benchmark, buildDiagnostics);
  const nextIncrementalCacheRoutes: Record<
    string,
    IncrementalBuildRouteCacheEntry
  > = {};
  const routeBuildResult = await runNodeBuildTasks({
    benchmark,
    buildDiagnostics,
    buildInputs,
    config,
    nextIncrementalCacheRoutes,
  });

  const validation = await finishNodeBuild({
    globalFingerprint: routeBuildResult.globalFingerprint,
    benchmark,
    buildDiagnostics,
    buildInputs,
    config,
    nextIncrementalCacheRoutes,
  });

  return {
    benchmark: benchmark?.finish(),
    cacheHits: routeBuildResult.cacheHits,
    routesBuilt: routeBuildResult.routesBuilt,
    validation,
  };
}

function createBuildDiagnostics(
  config: BuildNodeRunConfig,
  benchmark: ReturnType<typeof createBuildBenchmark> | undefined,
): BuildDiagnostics | undefined {
  if (!benchmark && !config.memoizeDataSources) {
    return;
  }

  return {
    dataSourceCache: config.memoizeDataSources ? new Map() : undefined,
    recordComponentRender: benchmark?.recordComponentRender,
    recordDataSourceCall: benchmark?.recordDataSourceCall,
  };
}

async function timeBuildPhase<T>(
  benchmark: ReturnType<typeof createBuildBenchmark> | undefined,
  name: string,
  fn: () => Promise<T>,
) {
  return benchmark ? await benchmark.timePhase(name, fn) : await fn();
}

async function prepareNodeBuild(config: BuildNodeRunConfig) {
  const benchmark = config.collectBenchmark
    ? createBuildBenchmark(config.outputDirectory)
    : undefined;

  await timeBuildPhase(benchmark, "prepareOutputDirectory", () =>
    prepareBuildOutputDirectory({
      outputDirectory: config.outputDirectory,
      preservesCurrentOutput: Boolean(config.localCache),
    })
  );
  return benchmark;
}

async function prepareBuildOutputDirectory({
  outputDirectory,
  preservesCurrentOutput,
}: {
  outputDirectory: string;
  preservesCurrentOutput: boolean;
}) {
  if (!preservesCurrentOutput) {
    await Promise.all([
      removeOutputDirectoryContents(outputDirectory),
      clearIncrementalBuildCache(outputDirectory),
    ]);
  }

  await mkdir(outputDirectory, { recursive: true });
}

async function loadBuildInputs({
  bundlePlugins,
  pluginFingerprint,
  indexCache,
  cwd,
  incremental,
  outputDirectory,
  pluginDefinitions,
  routeConcurrency,
}: {
  bundlePlugins?: boolean;
  pluginFingerprint: string | null;
  indexCache?: BuildNodeRunConfig["indexCache"];
  cwd: string;
  incremental: boolean;
  outputDirectory: string;
  pluginDefinitions: PluginOptions[];
  routeConcurrency: number;
}, active: ActivePlugins, benchmark?: ReturnType<typeof createBuildBenchmark>, buildDiagnostics?: BuildDiagnostics) {
  if (incremental && pluginFingerprint) {
    const locks = await hashDependencyTasks(cwd, [
      ...packageDependencyTasks(),
      { type: "readTextFile", payload: { path: "tsconfig.json", type: "dependencies" } },
    ]);
    const key = fingerprint(JSON.stringify([pluginFingerprint, locks, Boolean(bundlePlugins)]));
    pluginFingerprint = key;
    if (bundlePlugins && indexCache) {
      const { preparePluginBundles } = await import("./pluginBundles.ts");
      pluginDefinitions = await timeBuildPhase(benchmark, "bundlePlugins", () =>
        preparePluginBundles(cwd, pluginDefinitions, key, indexCache)
      );
    }
  }
  const { plugins, router, messageTasks } = await timeBuildPhase(benchmark, "importPlugins", () =>
    importPlugins({
      cwd,
      pluginDefinitions,
      outputDirectory,
      initLoadApi: (tasks) => ({
        ...initNodeLoadApi(tasks),
        indexFile: indexCache?.forTasks(tasks),
      }),
      mode: "production",
    })
  );
  active.plugins = plugins;
  const prepareTasks = messageTasks.concat(await timeBuildPhase(benchmark, "preparePlugins", () =>
    preparePlugins(plugins)
  ));
  const discover = () => router.getAllRoutes({ buildDiagnostics, routeConcurrency });
  // Discovery runs even for warm builds. Its file reads describe the index,
  // not every output. Route fingerprints cover the resulting items and uses.
  const isolateDiscovery = incremental && singleRouter(plugins)?.api.usesExpandedRoutes;
  const { routes, tasks: routerTasks } = await timeBuildPhase(
    benchmark,
    "routingExpansion",
    async () => isolateDiscovery ? (await runWithTaskLog(discover)).result : discover(),
  );

  if (!routes) {
    throw new Error("No routes found");
  }
  active.routes = routes;

  const routeOutputs = new Map<string, boolean | undefined>();
  if (!incremental) {
    return { plugins, prepareTasks, router, routerTasks, routes, routeOutputs, pluginFingerprint };
  }

  const rendererDependencyInfo = await timeBuildPhase(
    benchmark,
    "rendererDependencyInfo",
    () => getRendererDependencyInfo(plugins),
  );
  const globalDependencyTasks = await timeBuildPhase(
    benchmark,
    "dependencyNormalization",
    async () =>
      normalizeDependencyTasks(
        getGlobalDependencyTasks({
          plugins,
          prepareTasks,
          rendererDependencyInfo,
          routerTasks,
        }),
        cwd,
      ),
  );

  return {
    pluginFingerprint,
    globalDependencyTasks,
    indexCache,
    routeOutputs,
    plugins,
    prepareTasks,
    rendererDependencyInfo,
    router,
    routerTasks,
    routes,
  };
}

async function runNodeBuildTasks({
  benchmark,
  buildDiagnostics,
  buildInputs,
  config,
  nextIncrementalCacheRoutes,
}: {
  benchmark?: ReturnType<typeof createBuildBenchmark>;
  buildDiagnostics?: BuildDiagnostics;
  buildInputs: BuildInputs;
  config: BuildNodeRunConfig;
  nextIncrementalCacheRoutes: Record<string, IncrementalBuildRouteCacheEntry>;
}) {
  const previous = config.localCache;
  if (previous) {
    const active = !config.preservesCurrentOutput ? [] : Object.keys(buildInputs.routes)
      .filter((url) => buildInputs.routes[url].layout).map(toRouteOutputUrl);
    await removeDeletedRouteOutputs(config.outputDirectory, previous.cache, active);
    if (!config.incremental) await clearIncrementalBuildCache(config.outputDirectory);
  }
  await runPrepareAndRouterTasks(benchmark, config, buildInputs);

  return await runCachedBuildTasks(
    benchmark,
    buildDiagnostics,
    config,
    buildInputs,
    nextIncrementalCacheRoutes,
  );
}

async function runPrepareAndRouterTasks(
  benchmark: ReturnType<typeof createBuildBenchmark> | undefined,
  config: BuildNodeRunConfig,
  buildInputs: BuildInputs,
) {
  await runTaskQueue({
    benchmark,
    outputDirectory: config.outputDirectory,
    tasks: buildInputs.prepareTasks.concat(buildInputs.routerTasks),
    generated: generatedAssets(),
  });
}

async function runCachedBuildTasks(
  benchmark: ReturnType<typeof createBuildBenchmark> | undefined,
  buildDiagnostics: BuildDiagnostics | undefined,
  config: BuildNodeRunConfig,
  buildInputs: BuildInputs,
  nextIncrementalCacheRoutes: Record<string, IncrementalBuildRouteCacheEntry>,
) {
  const previousCache = getPreviousIncrementalCache(config);

  return await runBuildTasks({
    pluginFingerprint: buildInputs.pluginFingerprint,
    benchmark,
    buildDiagnostics,
    cwd: config.cwd,
    outputDirectory: config.outputDirectory,
    incrementalCache: previousCache?.cache,
    incrementalCacheSource: previousCache?.source,
    incrementalCacheEnabled: config.incremental,
    nextIncrementalCacheRoutes,
    globalDependencyTasks: buildInputs.globalDependencyTasks,
    routeOutputs: buildInputs.routeOutputs,
    rendererDependencyInfo: buildInputs.rendererDependencyInfo,
    onProgress: config.onProgress,
    routeConcurrency: config.routeConcurrency,
    router: buildInputs.router,
    plugins: buildInputs.plugins,
    tasks: createRouteBuildTasks(buildInputs.routes, config.outputDirectory),
  });
}

function getPreviousIncrementalCache(config: BuildNodeRunConfig) {
  return config.incremental ? config.previousCache : undefined;
}

async function finishNodeBuild({
  globalFingerprint,
  benchmark,
  buildDiagnostics: _buildDiagnostics,
  buildInputs,
  config,
  nextIncrementalCacheRoutes,
}: {
  globalFingerprint: string | null;
  benchmark?: ReturnType<typeof createBuildBenchmark>;
  buildDiagnostics?: BuildDiagnostics;
  buildInputs: BuildInputs;
  config: BuildNodeRunConfig;
  nextIncrementalCacheRoutes: Record<string, IncrementalBuildRouteCacheEntry>;
}) {
  await timeBuildPhase(benchmark, "finishPlugins", async () => {
    const copier = config.indexCache && await createAssetCopier(config.indexCache, config.outputDirectory);
    await runTaskQueue({
      benchmark,
      copy: copier?.copy,
      generated: generatedAssets(),
      outputDirectory: config.outputDirectory,
      tasks: await finishPlugins(buildInputs.plugins, buildInputs.routeOutputs),
    });
    await copier?.finish();
    await generatedAssets()?.finishPhase();
  });
  if (buildInputs.plugins.some(({ api }) => api.afterWrite)) {
    await timeBuildPhase(benchmark, "afterWrite", async () =>
      runTaskQueue({
        benchmark,
        outputDirectory: config.outputDirectory,
        tasks: await finishPlugins(buildInputs.plugins, buildInputs.routeOutputs, "afterWrite"),
        generated: generatedAssets(),
      })
    );
  }

  await generatedAssets()?.finishPhase();
  await timeBuildPhase(benchmark, "cleanupPlugins", () =>
    cleanUpPlugins(buildInputs.plugins, buildInputs.routes)
  );

  const validation = config.validateOutput
    ? await timeBuildPhase(benchmark, "validation", async () => {
      const { validateHtmlDirectory } = await import("../utilities/htmlValidation.ts");
      return validateHtmlDirectory(config.outputDirectory);
    })
    : undefined;

  if (config.incremental) {
    if (buildInputs.indexCache) {
      if (await buildInputs.indexCache.droppedSnapshot("plugin-bundle:v2")) {
        const { releasePluginBundles } = await import("./pluginBundles.ts");
        await releasePluginBundles(config.cwd, buildInputs.indexCache);
      }
    }
    await timeBuildPhase(
      benchmark,
      "writeIncrementalCache",
      () =>
        writeIncrementalBuildCache(
          config.outputDirectory,
          nextIncrementalCacheRoutes,
          config.preservesCurrentOutput ? config.previousCache?.cache : undefined,
          config.cacheArchive ?? false,
          globalFingerprint,
          buildInputs.indexCache
            ? () => timeBuildPhase(benchmark, "saveIndexCache", buildInputs.indexCache!.save)
            : undefined,
        ),
    );
  }
  return validation;
}

function createRouteBuildTasks(
  routes: Record<string, Route>,
  outputDirectory: string,
): BuildTask[] {
  return Object.entries(routes)
    .filter(([, route]) => Boolean(route.layout))
    .map(([url, route]) => ({
      type: "build" as const,
      payload: {
        route,
        dir: path.join(outputDirectory, url),
        url: toRouteOutputUrl(url),
      },
    }));
}

function toRouteOutputUrl(url: string) {
  return url === "/" ? "/" : "/" + url + "/";
}

async function getRendererDependencyInfo(
  plugins: Awaited<ReturnType<typeof importPlugins>>["plugins"],
): Promise<RendererDependencyInfo | undefined> {
  const send = createSend(plugins);

  if (
    !(await send("htmlisp-renderer-plugin", {
      type: "ping",
      payload: undefined,
    }))
  ) {
    return;
  }

  return (await send("htmlisp-renderer-plugin", {
    type: "getComponentDependencyGraph",
    payload: undefined,
  })) as RendererDependencyInfo | undefined;
}

function getGlobalDependencyTasks({
  plugins,
  prepareTasks,
  rendererDependencyInfo,
  routerTasks,
}: {
  plugins: Awaited<ReturnType<typeof importPlugins>>["plugins"];
  prepareTasks: WorkerTasks;
  rendererDependencyInfo?: RendererDependencyInfo;
  routerTasks: WorkerTasks;
}) {
  return prepareTasks
    .concat(routerTasks)
    .concat(
      plugins.flatMap(({ meta, moduleTasks = [], tasks }) =>
        meta.name === "htmlisp-renderer-plugin"
          ? moduleTasks.concat(
              rendererDependencyInfo?.globalDependencyTasks ?? tasks,
            )
          : moduleTasks.concat(tasks),
      ),
    );
}

function getComponentDependencyTasks(
  rendererDependencyInfo: RendererDependencyInfo | undefined,
  layoutName: string,
) {
  return (
    rendererDependencyInfo?.componentGraph[layoutName]?.dependencyTasks ?? []
  );
}

function singleRouter(plugins: BuildPlugins) {
  const routers = plugins.filter(({ api }) => api.getAllRoutes || api.matchRoute);
  return routers.length === 1 ? routers[0] : undefined;
}

async function runBuildTasks({
  pluginFingerprint,
  routeOutputs,
  benchmark,
  buildDiagnostics,
  cwd,
  outputDirectory,
  incrementalCache,
  incrementalCacheSource,
  incrementalCacheEnabled,
  nextIncrementalCacheRoutes,
  globalDependencyTasks,
  rendererDependencyInfo,
  onProgress,
  routeConcurrency,
  router,
  plugins,
  tasks,
}: RunBuildTasksOptions) {
  const globalFingerprint = globalDependencyTasks && pluginFingerprint
    ? await timeBuildPhase(benchmark, "globalDependencyHash", async () => {
      const dependencies = await hashNormalizedDependencyTasks(cwd, globalDependencyTasks);
      const assets = await drainAll(plugins.flatMap(({ api }) =>
        api.assetFingerprint ? [Promise.resolve().then(() => api.assetFingerprint!())] : []
      ));
      return dependencies && fingerprint(JSON.stringify([pluginFingerprint, dependencies, assets]));
    })
    : null;
  if (incrementalCacheSource?.kind === "http" &&
    (!globalFingerprint || incrementalCache?.globalFingerprint !== globalFingerprint)) {
    incrementalCache = undefined;
  }
  let cacheHits = 0;
  let routesBuilt = 0;
  // Multiple routers can disagree about expansion and first-match precedence.
  const owner = singleRouter(plugins);
  const expanded = globalFingerprint && owner?.api.usesExpandedRoutes
    ? new Map(tasks.map(({ payload }) => [payload.url, payload.route]))
    : undefined;
  const routeExists = owner?.api.routeExists
    ? (url: string) => owner.api.routeExists?.(url, owner.context)
    : undefined;
  // A new component or optional utility is absent from the previous task log.
  const layoutKeys = new Map<string, string>();
  function layoutFingerprint(layout: string) {
    const graph = rendererDependencyInfo?.componentGraph;
    if (!globalFingerprint || !graph?.[layout]) return globalFingerprint;
    const known = layoutKeys.get(layout);
    if (known) return known;
    const names = [layout, ...graph[layout].transitiveDependencies];
    const key = fingerprint(JSON.stringify([
      globalFingerprint, names.map((name) => [name, Boolean(graph[name]?.utilitiesPath)]),
    ]));
    layoutKeys.set(layout, key);
    return key;
  }

  function prepare(task: BuildTask) {
    // Shared data-source promises may log reads on a different route.
    const reuseBeforeMatch = Boolean(
      globalFingerprint && !buildDiagnostics?.dataSourceCache &&
      owner?.api.canReuseBeforeMatch?.(task.payload.url, owner.context),
    );
    const layoutKey = layoutFingerprint(task.payload.route.layout);
    return prepareBuildTask({
      routeOutputs,
      benchmark,
      buildDiagnostics,
      cwd,
      expanded,
      globalFingerprint: reuseBeforeMatch ? `expanded:${layoutKey}` : layoutKey,
      reuseBeforeMatch,
      incrementalCache,
      incrementalCacheEnabled,
      incrementalCacheSource,
      nextIncrementalCacheRoutes,
      outputDirectory,
      plugins,
      rendererDependencyInfo,
      routeExists,
      router,
      task,
    });
  }

  const closeArchive = incrementalCache && incrementalCacheSource &&
    prepareIncrementalBuildCacheArchive(incrementalCache, incrementalCacheSource,
      (fn) => timeBuildPhase(benchmark, "restoreCacheArchive", fn));
  type Plan = Awaited<ReturnType<typeof prepare>>;
  async function run(task: BuildTask, prepared?: Plan) {
    const result = await processBuildTask(prepared ?? await prepare(task));

    cacheHits += result.cacheHit ? 1 : 0;
    routesBuilt += result.routeBuilt ? 1 : 0;

    onProgress?.({
      cacheHits,
      completedRoutes: cacheHits + routesBuilt,
      routesBuilt,
      status: result.cacheHit ? "reused" : "rebuilt",
      totalRoutes: tasks.length,
      url: task.payload.url,
    });
  }
  try {
    if (closeArchive) {
      // Spread the sample across the site so adjacent pages sharing a
      // layout don't dominate. Reuse each match exactly once.
      const sample = new Map<number, Plan>();
      if (incrementalCacheSource?.kind === "http" && incrementalCache &&
        Object.keys(incrementalCache.routes).length >= 32) {
        const count = Math.min(tasks.length, 8);
        // Vary the offset in each stratum. A fixed stride can select just
        // one layout when the same group of pages repeats across the site.
        const indices = Array.from({ length: count }, (_, i) =>
          Math.floor((i + ((i * 5 + 3) % 8 + 0.5) / 8) * tasks.length / count)
        );
        await runWithConcurrency(indices, routeConcurrency, async (i) => {
          sample.set(i, await prepare(tasks[i]));
        });
        const hits = [...sample.values()].filter((plan) => plan.eligible);
        if (hits.length <= 2 && count) {
          const routes = incrementalCache.routes;
          const outputs = hits.reduce((sum, { options }) =>
            sum + routes[options.task.payload.url].outputPaths.length, 0);
          incrementalCacheSource.transfer = {
            sampled: count, outputs, remaining: tasks.length - count, observed: 0,
            total: tasks.length,
            archiveBytes: incrementalCache.archive?.size ?? Infinity,
            concurrency: routeConcurrency, requested: 0, bytes: 0, latency: 0, completed: 0,
          };
        }
      }
      // Drain in-flight readers before closing the shared temporary file.
      let failure: { error: unknown } | undefined;
      await runWithConcurrency(tasks, routeConcurrency, async (task, i) => {
        if (failure) return;
        const plan = sample.get(i);
        sample.delete(i);
        try {
          const prepared = plan ?? await prepare(task);
          const transfer = incrementalCacheSource?.kind === "http" && incrementalCacheSource.transfer;
          if (!plan && transfer) {
            transfer.remaining--;
            transfer.observed++;
            if (prepared.eligible) {
              transfer.outputs += incrementalCache!.routes[task.payload.url].outputPaths.length;
            }
          }
          await run(task, prepared);
        } catch (error) { failure ??= { error }; }
      });
      if (failure) throw failure.error;
    } else await runWithConcurrency(tasks, routeConcurrency, (task) => run(task));
  } finally {
    await closeArchive?.();
  }

  return { cacheHits, nextIncrementalCacheRoutes, routesBuilt, globalFingerprint };
}

type RouteReads = NonNullable<IncrementalBuildRouteCacheEntry["reads"]>;

function trackRouteReads(
  expanded: Map<string, Route>,
  exists: MatchRoute["exists"],
  definition: Route,
) {
  const collections = new Set<string>();
  const links = new Set<string>();
  const matches = new Set<string>();
  return {
    collections, links, matches,
    reads(): RouteReads {
      return {
        collections: [...collections].sort(),
        links: [...links].sort(),
        matches: [...matches].sort(),
      };
    },
    snapshot(route: Route, reads: RouteReads | undefined) {
      const parent = route.parentDataSources;
      const parentDataSources = parent && { ...parent };
      let context = route.context;
      for (const [name, value] of Object.entries(parent ?? {})) {
        if (!Array.isArray(value)) continue;
        // The matched context also exposes parent data. Keep overrides but
        // never serialize the same collection through both properties.
        if (context && !Array.isArray(context) && context[name] === value) {
          if (context === route.context) context = { ...context };
          delete context[name];
        }
        parentDataSources![name] = reads?.collections.includes(name)
          ? definition.parentDataSources?.[name] ?? value
          : undefined;
      }
      return {
        ...route,
        context,
        parentDataSources,
        links: Object.fromEntries((reads?.links ?? []).map((url) => [url, exists?.(url)])),
        matches: Object.fromEntries((reads?.matches ?? []).map((url) => [url, expanded.get(url)])),
      };
    },
  };
}

async function prepareBuildTask(options: ProcessBuildTaskOptions) {
  const { benchmark, buildDiagnostics, cwd, expanded, globalFingerprint, incrementalCache,
    reuseBeforeMatch, routeExists, router, task } = options;
  DEBUG &&
    console.log("node build - running task", task.type, task.payload.url);
  benchmark?.markTaskProcessed();

  const tracker = expanded && trackRouteReads(expanded, routeExists, task.payload.route);
  const diagnostics = tracker
    ? { ...buildDiagnostics, observeCollection: (name: string) => tracker.collections.add(name) }
    : buildDiagnostics;
  const match = () => prepareRouteBuildInput(router, task, benchmark, diagnostics);
  const resolved = reuseBeforeMatch ? undefined : await match();
  const cacheRoute = resolved?.matchedRoute ?? task.payload.route;
  const previous = incrementalCache?.routes[task.payload.url];
  const eligible = !!previous && previous.fingerprint === await hashRouteFingerprint(
    cwd, globalFingerprint, tracker ? tracker.snapshot(cacheRoute, previous.reads) : cacheRoute,
    previous.dependencyTasks,
  );
  return { options, tracker, match, resolved, cacheRoute, eligible };
}

async function processBuildTask({
  options, tracker, match, resolved, cacheRoute, eligible,
}: Awaited<ReturnType<typeof prepareBuildTask>>): Promise<ProcessBuildTaskResult> {
  const { routeOutputs, benchmark, buildDiagnostics, cwd, globalFingerprint, incrementalCache,
    incrementalCacheEnabled, incrementalCacheSource, nextIncrementalCacheRoutes, outputDirectory,
    plugins, rendererDependencyInfo, routeExists, router, task } = options;
  const cacheRestore = incrementalCache && await timeBuildPhase(benchmark, "cacheRestore", () =>
    restoreRouteBuildFromCache({
      eligible,
      incrementalCache,
      incrementalCacheSource,
      nextIncrementalCacheRoutes,
      outputDirectory,
      url: task.payload.url,
    })
  );

  if (cacheRestore) {
    const entry = nextIncrementalCacheRoutes[task.payload.url];
    routeOutputs.set(entry.outputPaths[0], entry.noindex);
    return { cacheHit: true, routeBuilt: false };
  }

  const routeBuildInput = resolved ?? await match();
  const matchRoute: MatchRoute = (url) => {
    tracker?.matches.add(toRouteOutputUrl(url.replace(/^\/+|\/+$/g, "") || "/"));
    return router.matchRoute(url, buildDiagnostics);
  };
  if (routeExists) {
    matchRoute.exists = (url) => {
      tracker?.links.add(url);
      return routeExists(url);
    };
  }
  await buildRouteOutput({
    routeOutputs,
    benchmark,
    buildDiagnostics,
    cacheRoute,
    tracker,
    cwd,
    dir: task.payload.dir,
    globalFingerprint,
    incrementalCacheEnabled,
    matchDependencyTasks: routeBuildInput.matchDependencyTasks,
    matchRoute,
    matchedRoute: routeBuildInput.matchedRoute,
    nextIncrementalCacheRoutes,
    outputDirectory,
    plugins,
    rendererDependencyInfo,
    url: task.payload.url,
  });

  return { cacheHit: false, routeBuilt: true };
}

async function prepareRouteBuildInput(
  router: ProcessBuildTaskOptions["router"],
  task: BuildTask,
  benchmark?: ReturnType<typeof createBuildBenchmark>,
  buildDiagnostics?: BuildDiagnostics,
) {
  const { result: matchedRoute, tasks: matchDependencyTasks } =
    await timeBuildPhase(benchmark, "routeMatch", () =>
      runWithTaskLog(() =>
        router.matchRoute(task.payload.url, buildDiagnostics)
      )
    );

  if (!matchedRoute) {
    throw new Error(`Failed to find route ${task.payload.url} while building`);
  }

  return { matchedRoute, matchDependencyTasks };
}

async function buildRouteOutput({
  routeOutputs,
  benchmark,
  buildDiagnostics,
  cacheRoute,
  tracker,
  cwd,
  dir,
  globalFingerprint,
  incrementalCacheEnabled,
  matchDependencyTasks,
  matchRoute,
  matchedRoute,
  nextIncrementalCacheRoutes,
  outputDirectory,
  plugins,
  rendererDependencyInfo,
  url,
}: BuildRouteOutputOptions) {
  const routeStartTime = performance.now();
  const { renderResult, renderDependencyTasks } = await timeBuildPhase(
    benchmark,
    "routeRender",
    () =>
      renderRoute({
        buildDiagnostics,
        matchRoute,
        matchedRoute,
        plugins,
        url,
      }),
  );
  await timeBuildPhase(benchmark, "renderTasks", () =>
    runTaskQueue({
      benchmark,
      outputDirectory,
      tasks: renderResult.tasks,
    })
  );

  const writeResult = await timeBuildPhase(benchmark, "writeFiles", () =>
    writeRenderedPage({
      dir,
      markup: renderResult.markup,
      outputDirectory,
      url,
    })
  );
  const noindex = writeResult.outputPath.endsWith(".html") &&
    hasNoindexRobotsMeta(renderResult.markup);
  routeOutputs.set(writeResult.outputPath, noindex);
  if (!incrementalCacheEnabled) {
    recordRouteBenchmark({ benchmark, routeStartTime, url, writeResult });
    return;
  }

  const dependencyTasks = await timeBuildPhase(
    benchmark,
    "routeDependencyNormalization",
    async () =>
      normalizeDependencyTasks(
        matchDependencyTasks.concat(
          getComponentDependencyTasks(rendererDependencyInfo, matchedRoute.layout),
          renderDependencyTasks,
        ),
        cwd,
      ),
  );
  const outputs = new Map<string, string | Uint8Array>([[writeResult.outputPath, writeResult.output]]);
  for (const task of renderResult.tasks) {
    if (task.type !== "writeFile" && task.type !== "writeTextFile") continue;
    const { outputDirectory: root, file, data } = task.payload;
    if (root.endsWith(".html")) continue; // Skipped by executeWriteTask.
    const relative = path.relative(outputDirectory, path.join(root, file));
    if (relative !== writeResult.outputPath && relative !== CACHE_MANIFEST_PATH && relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      outputs.set(relative, data);
    }
  }

  const reads = tracker?.reads();
  await timeBuildPhase(benchmark, "cacheUpdate", () =>
    updateRouteBuildCache({
      noindex,
      cwd,
      dependencyTasks,
      globalFingerprint,
      incrementalCacheEnabled,
      matchedRoute: tracker ? tracker.snapshot(cacheRoute, reads) : cacheRoute,
      reads,
      nextIncrementalCacheRoutes,
      outputDirectory,
      outputs,
      url,
    })
  );

  recordRouteBenchmark({ benchmark, routeStartTime, url, writeResult });
}

async function renderRoute({
  buildDiagnostics,
  matchRoute,
  matchedRoute,
  plugins,
  url,
}: {
  buildDiagnostics?: BuildDiagnostics;
  matchRoute: MatchRoute;
  matchedRoute: Route;
  plugins: BuildPlugins;
  url: string;
}) {
  const { result: renderResult, tasks: renderDependencyTasks } =
    await runWithTaskLog(() =>
      applyPlugins({
        buildDiagnostics,
        plugins,
        url,
        route: matchedRoute,
        matchRoute,
      }),
    );

  return { renderDependencyTasks, renderResult };
}

function recordRouteBenchmark({
  benchmark,
  routeStartTime,
  url,
  writeResult,
}: {
  benchmark?: ReturnType<typeof createBuildBenchmark>;
  routeStartTime: number;
  url: string;
  writeResult: Awaited<ReturnType<typeof writeRenderedPage>>;
}) {
  benchmark?.recordRoute({
    bytesWritten: writeResult.bytesWritten,
    durationMs: performance.now() - routeStartTime,
    memoryRssBytes: process.memoryUsage().rss,
    outputPath: writeResult.outputPath,
    url,
  });
}

export { buildNode };
export type { BuildBenchmark, BuildNodeResult, BuildProgressEvent };
