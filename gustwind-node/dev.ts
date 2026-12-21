import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import * as path from "node:path";
import {
  applyPlugins,
  cleanUpPlugins,
  failPlugins,
  finishPlugins,
  importPlugins,
  preparePlugins,
} from "../gustwind-utilities/plugins.ts";
import { evaluateTasks } from "../gustwind-dev-server/evaluateTasks.ts";
import { initDevLoadApi, stopModuleBundler } from "../load-adapters/node.ts";
import type { BuildWorkerEvent, PluginOptions } from "../types.ts";
import { contentType } from "../utilities/contentType.ts";
import { isDebugEnabled } from "../utilities/runtime.ts";
import { stripVoidElementClosers } from "../utilities/stripVoidElementClosers.ts";
import type { Plugin, ViteDevServer } from "vite";

const DEBUG = isDebugEnabled();

type DevServer = {
  close(): Promise<void>;
  port: number;
  url: string;
};
type DevNext = (error?: unknown) => void;

type ActiveRuntime = Awaited<ReturnType<typeof loadRuntime>>;
type PluginDefinitionsSource =
  | PluginOptions[]
  | (() => PluginOptions[] | Promise<PluginOptions[]>);
type DevServerState = {
  closed: boolean;
  reloadPromise: Promise<void>;
  runtime: ActiveRuntime;
};
type DevServerOptions = {
  cwd: string;
  pluginDefinitions: PluginDefinitionsSource;
  port?: number;
  host?: string;
  watchPaths?: string[];
};
type DevHttpServer = ReturnType<typeof createHttpServer>;

async function startDevServer(options: DevServerOptions): Promise<DevServer> {
  const {
    cwd,
    pluginDefinitions,
    port = 3000,
    host = "127.0.0.1",
    watchPaths = [],
  } = options;
  const watchedPaths = new Set<string>();
  let requestHandler:
    | ((req: IncomingMessage, res: ServerResponse) => void)
    | undefined;
  const state = await createDevServerState({ cwd, pluginDefinitions });
  const httpServer = createDevHttpServer({
    getRequestHandler: () => requestHandler,
  });
  let vite: ViteDevServer | undefined;
  try {
    vite = await createDevViteServer({ cwd, host, httpServer, pluginDefinitions, state, watchedPaths });
    await watchTasks(vite, watchedPaths, state.runtime.initialTasks);
    await addWatchPaths(vite, watchedPaths, watchPaths);
    // Chokidar's add() returns before its initial scan finishes. Vite may
    // already have emitted ready; only wait on watchers known to be starting.
    const watcher = vite.watcher;
    if ("_readyEmitted" in watcher && watcher._readyEmitted === false) {
      await once(watcher, "ready");
    }
    registerDevMiddleware({ reqState: state, vite, watchedPaths });
    requestHandler = vite.middlewares;
    await listenHttpServer({ host, httpServer, port });
  } catch (error) {
    state.closed = true;
    await vite?.close().catch((cause) => console.error("Failed to close Vite", cause));
    await stopModuleBundler().catch((cause) => console.error("Failed to stop bundler", cause));
    return failPlugins(state.runtime.plugins, error, state.runtime.routes);
  }
  const server = vite;
  const address = httpServer.address();
  const listeningPort =
    typeof address === "object" && address ? address.port : port;

  return {
    async close() {
      await closeDevServer({ httpServer, state, vite: server });
    },
    port: listeningPort,
    url: `http://${host}:${listeningPort}/`,
  };
}

async function createDevServerState(
  {
    cwd,
    pluginDefinitions,
  }: Pick<DevServerOptions, "cwd" | "pluginDefinitions">,
): Promise<DevServerState> {
  return {
    closed: false,
    reloadPromise: Promise.resolve(),
    runtime: await loadRuntime({ cwd, pluginDefinitions }),
  };
}

function createDevHttpServer(
  {
    getRequestHandler,
  }: {
    getRequestHandler(): ((req: IncomingMessage, res: ServerResponse) => void)
      | undefined;
  },
) {
  return createHttpServer((req, res) => {
    getRequestHandler()?.(req, res);
  });
}

async function createDevViteServer(
  {
    cwd,
    host,
    httpServer,
    pluginDefinitions,
    state,
    watchedPaths,
  }: {
    cwd: string;
    host: string;
    httpServer: DevHttpServer;
    pluginDefinitions: PluginDefinitionsSource;
    state: DevServerState;
    watchedPaths: Set<string>;
  },
) {
  const { createServer } = await import("vite");
  return createServer({
    appType: "custom",
    root: cwd,
    plugins: [
      createRuntimeReloadPlugin({
        cwd,
        watchedPaths,
        getClosed: () => state.closed,
        getState: () => state.runtime,
        loadRuntime: () => loadRuntime({ cwd, pluginDefinitions }),
        setReloadPromise(nextReloadPromise) {
          state.reloadPromise = nextReloadPromise;
        },
        getReloadPromise: () => state.reloadPromise,
        setState(nextRuntime) {
          state.runtime = nextRuntime;
        },
      }),
    ],
    server: {
      host,
      // Coalesce bursts until the last write instead of dropping a quick
      // correction during the watcher's change-event throttle window.
      watch: { awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 15 } },
      hmr: {
        host,
        server: httpServer,
      },
      middlewareMode: true,
    },
  });
}

async function closeDevServer(
  {
    httpServer,
    state,
    vite,
  }: {
    httpServer: DevHttpServer;
    state: DevServerState;
    vite: ViteDevServer;
  },
) {
  if (state.closed) {
    return;
  }

  state.closed = true;
  await state.reloadPromise;
  const failures: unknown[] = [];
  for (const close of [
    () => cleanUpPlugins(state.runtime.plugins, state.runtime.routes),
    stopModuleBundler,
    () => vite.close(),
    () => closeHttpServer(httpServer),
  ]) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "Development server shutdown failed");
}

function closeHttpServer(httpServer: DevHttpServer) {
  return new Promise<void>((resolve, reject) => {
    httpServer.close((error) => (error ? reject(error) : resolve()));
  });
}

function registerDevMiddleware({
  reqState,
  vite,
  watchedPaths,
}: {
  reqState: DevServerState;
  vite: ViteDevServer;
  watchedPaths: Set<string>;
}) {
  vite.middlewares.use((req, res, next) =>
    handleDevMiddlewareRequest(reqState, vite, watchedPaths, req, res, next),
  );
}

async function handleDevMiddlewareRequest(
  reqState: DevServerState,
  vite: ViteDevServer,
  watchedPaths: Set<string>,
  req: IncomingMessage,
  res: ServerResponse,
  next: DevNext,
) {
  if (!req.url) {
    next();
    return;
  }

  try {
    await dispatchDevMiddlewareRequest(reqState, vite, watchedPaths, req, res, next);
  } catch (error) {
    handleDevMiddlewareError(vite, next, error);
  }
}

async function dispatchDevMiddlewareRequest(
  reqState: DevServerState,
  vite: ViteDevServer,
  watchedPaths: Set<string>,
  req: IncomingMessage,
  res: ServerResponse,
  next: DevNext,
) {
  const handled = await handleRequest({
    vite,
    req,
    res,
    state: reqState.runtime,
    watchTasks(tasks) {
      return watchTasks(vite, watchedPaths, tasks);
    },
  });

  if (!handled) {
    next();
  }
}

function handleDevMiddlewareError(
  vite: ViteDevServer,
  next: DevNext,
  error: unknown,
) {
  if (error instanceof Error) {
    vite.ssrFixStacktrace(error);
  }

  next(error);
}

async function listenHttpServer({
  host,
  httpServer,
  port,
}: {
  host: string;
  httpServer: ReturnType<typeof createHttpServer>;
  port: number;
}) {
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
}

async function handleRequest({
  vite,
  req,
  res,
  state,
  watchTasks,
}: {
  vite: ViteDevServer;
  req: IncomingMessage;
  res: ServerResponse;
  state: ActiveRuntime;
  watchTasks(tasks: BuildWorkerEvent[]): Promise<void>;
}) {
  const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
  const routeHandled = await handleRouteRequest({
    pathname,
    res,
    state,
    vite,
    watchTasks,
  });

  if (routeHandled) {
    return true;
  }

  const assetHandled = await handleGeneratedAssetRequest({
    pathname,
    res,
    state,
    watchTasks,
  });

  if (assetHandled) {
    return true;
  }

  sendNotFoundResponse(res, pathname, state);

  return true;
}

async function handleRouteRequest({
  pathname,
  res,
  state,
  vite,
  watchTasks,
}: {
  pathname: string;
  res: ServerResponse;
  state: ActiveRuntime;
  vite: ViteDevServer;
  watchTasks(tasks: BuildWorkerEvent[]): Promise<void>;
}) {
  const matchedRoute = await state.router.matchRoute(pathname);

  if (!matchedRoute) {
    return false;
  }

  const { markup, tasks } = await applyPlugins({
    plugins: state.plugins,
    url: pathname,
    route: matchedRoute,
    matchRoute: state.router.matchRoute,
  });

  state.pathFs = await evaluateTasks(tasks);
  await watchTasks(tasks);

  sendResponse(
    res,
    200,
    await createRoutePayload({ markup, pathname, vite }),
    pathname.endsWith(".xml") ? contentType(".xml") : contentType(".html"),
  );

  return true;
}

async function createRoutePayload({
  markup,
  pathname,
  vite,
}: {
  markup: string;
  pathname: string;
  vite: ViteDevServer;
}) {
  return pathname.endsWith(".xml")
    ? markup
    : await vite.transformIndexHtml(pathname, stripVoidElementClosers(markup));
}

async function handleGeneratedAssetRequest({
  pathname,
  res,
  state,
  watchTasks,
}: {
  pathname: string;
  res: ServerResponse;
  state: ActiveRuntime;
  watchTasks(tasks: BuildWorkerEvent[]): Promise<void>;
}) {
  const prepareTasks = await preparePlugins(state.plugins);
  const finishTasks = await finishPlugins(state.plugins);
  const taskResults = await evaluateTasks(prepareTasks.concat(finishTasks));
  const matchedFsItem = taskResults[pathname] || state.pathFs[pathname];

  await watchTasks(prepareTasks.concat(finishTasks));

  if (!matchedFsItem) {
    return false;
  }

  if (matchedFsItem.type === "file") {
    sendResponse(
      res,
      200,
      matchedFsItem.data,
      contentType(path.extname(pathname)),
    );
    return true;
  }

  const asset = await readFile(matchedFsItem.path);
  sendResponse(res, 200, asset, contentType(path.extname(matchedFsItem.path)));

  return true;
}

function sendNotFoundResponse(
  res: ServerResponse,
  pathname: string,
  state: ActiveRuntime,
) {
  sendResponse(
    res,
    404,
    `No matching route in ${Object.keys(state.routes).join(", ")}.`,
    contentType(".txt"),
  );
}

async function loadRuntime({
  cwd,
  pluginDefinitions,
}: {
  cwd: string;
  pluginDefinitions: PluginDefinitionsSource;
}) {
  const resolvedPluginDefinitions =
    await resolvePluginDefinitions(pluginDefinitions);
  const { plugins, router, messageTasks } = await importPlugins({
    cwd,
    pluginDefinitions: resolvedPluginDefinitions,
    initLoadApi: initDevLoadApi,
    mode: "development",
    outputDirectory: "",
  });
  const prepareTasks = messageTasks.concat(await preparePlugins(plugins).catch((error) => failPlugins(plugins, error)));
  const { routes, tasks } = await router.getAllRoutes().catch((error) => failPlugins(plugins, error));
  const pathFs = await evaluateTasks(prepareTasks).catch((error) => failPlugins(plugins, error, routes));

  return {
    initialTasks: prepareTasks.concat(tasks),
    pathFs,
    plugins,
    router,
    routes,
  };
}

async function watchTasks(
  vite: ViteDevServer,
  watchedPaths: Set<string>,
  tasks: BuildWorkerEvent[],
) {
  await addWatchPaths(vite, watchedPaths, collectWatchPaths(tasks));
}

async function addWatchPaths(
  vite: ViteDevServer,
  watchedPaths: Set<string>,
  pathsToWatch: string[],
) {
  const nextPaths = pathsToWatch.filter((watchPath) => {
    if (watchedPaths.has(watchPath)) {
      return false;
    }

    watchedPaths.add(watchPath);
    return true;
  });

  if (nextPaths.length === 0) {
    return;
  }

  await vite.watcher.add(nextPaths);
  DEBUG && console.log("gustwind-node - watching", nextPaths);
}

function createRuntimeReloadPlugin({
  cwd,
  watchedPaths,
  getClosed,
  getState,
  loadRuntime,
  setReloadPromise,
  getReloadPromise,
  setState,
}: {
  cwd: string;
  watchedPaths: Set<string>;
  getClosed(): boolean;
  getState(): ActiveRuntime;
  loadRuntime(): Promise<ActiveRuntime>;
  setReloadPromise(reloadPromise: Promise<void>): void;
  getReloadPromise(): Promise<void>;
  setState(state: ActiveRuntime): void;
}): Plugin {
  return {
    name: "gustwind-runtime-reload",
    async handleHotUpdate({ file, server }) {
      if (getClosed() || shouldIgnoreWatchPath(file)) {
        return [];
      }

      const reloadPromise = getReloadPromise().then(async () => {
        if (getClosed()) {
          return;
        }

        try {
          const nextState = await loadRuntime();
          await watchTasks(server, watchedPaths, nextState.initialTasks).catch((error) =>
            failPlugins(nextState.plugins, error, nextState.routes)
          );
          const previousState = getState();
          setState(nextState);
          await cleanUpPlugins(previousState.plugins, previousState.routes);
          server.ws.send({ type: "full-reload" });
          DEBUG && console.log("gustwind-node - reloaded after", file);
        } catch (error) {
          console.error(`Failed to reload after editing ${file}. Fix the error and save again.`, error);
        }
      });

      setReloadPromise(reloadPromise);
      await reloadPromise;

      return [];
    },
  };
}

function collectWatchPaths(tasks: BuildWorkerEvent[]) {
  return tasks.flatMap(getWatchPath).filter(isWatchedPath);
}

function getWatchPath({ type, payload }: BuildWorkerEvent) {
  const getPath = watchPathReaders[type];

  return getPath ? getPath(payload as never) : [];
}

const watchPathReaders: Record<
  string,
  (payload: never) => string | string[] | undefined
> = {
  copyFiles: (
    payload: Extract<BuildWorkerEvent, { type: "copyFiles" }>["payload"],
  ) => payload.inputDirectory,
  listDirectory: getPayloadPath,
  loadJSON: getPayloadPath,
  loadModule: getPayloadPath,
  readTextFile: getPayloadPath,
};

function getPayloadPath(
  payload: Extract<
    BuildWorkerEvent,
    { type: "listDirectory" | "loadJSON" | "loadModule" | "readTextFile" }
  >["payload"],
) {
  return payload.path;
}

function isWatchedPath(watchPath: unknown): watchPath is string {
  return (
    typeof watchPath === "string" &&
    Boolean(watchPath) &&
    !shouldIgnoreWatchPath(watchPath)
  );
}

function shouldIgnoreWatchPath(filePath: string) {
  return filePath.startsWith("http://") || filePath.startsWith("https://");
}

async function resolvePluginDefinitions(
  pluginDefinitions: PluginDefinitionsSource,
) {
  return typeof pluginDefinitions === "function"
    ? await pluginDefinitions()
    : pluginDefinitions;
}

function sendResponse(
  res: ServerResponse,
  status: number,
  body: string | Uint8Array,
  type: string,
) {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.end(body);
}

export type { DevServer };
export { startDevServer };
