import type {
  Context,
  BuildDiagnostics,
  InitLoadApi,
  LoadedPlugin,
  MatchRoute,
  Mode,
  Plugin,
  PluginOptions,
  Render,
  RenderSync,
  Route,
  Routes,
  Send,
  Tasks,
} from "../types.ts";
import { isDebugEnabled } from "../utilities/runtime.ts";
import { drainAll } from "../utilities/concurrency.ts";

const DEBUG = isDebugEnabled();

export type PluginDefinition = LoadedPlugin["plugin"];
// Rendering uses legacy registration precedence. Broadcast replies follow the
// original configuration, independent of registration and completion order.
const broadcastOrder = new WeakMap<PluginDefinition[], PluginDefinition[]>();
type PluginRouter = {
  getAllRoutes(options?: {
    buildDiagnostics?: BuildDiagnostics;
    routeConcurrency?: number;
  }): ReturnType<typeof applyGetAllRoutes>;
  matchRoute(
    url: string,
    buildDiagnostics?: BuildDiagnostics,
  ): Promise<Route | undefined>;
};

async function importPlugins({
  cwd,
  initialImportedPlugins,
  pluginDefinitions,
  outputDirectory,
  initLoadApi,
  mode,
}: {
  cwd: string;
  initialImportedPlugins?: LoadedPlugin[];
  pluginDefinitions: PluginOptions[];
  outputDirectory: string;
  initLoadApi: InitLoadApi;
  mode: Mode;
}) {
  const loadedPluginDefinitions: PluginDefinition[] = [];
  let initialTasks: Tasks = [];

  if (initialImportedPlugins) {
    initialTasks = addInitialImportedPlugins(
      loadedPluginDefinitions,
      initialImportedPlugins,
    );
  }

  let router: PluginRouter;
  const { renderComponent, renderComponentSync } = createPluginRenderers(
    loadedPluginDefinitions,
    () => router.matchRoute,
  );

  try {
    initialTasks = initialTasks.concat(await loadConfiguredPlugins({
      cwd,
      initLoadApi,
      loadedPluginDefinitions,
      mode,
      outputDirectory,
      pluginDefinitions,
      renderComponent,
      renderComponentSync,
    }));
    for (const hook of ["renderLayout", "renderComponent", "renderComponentSync"] as const) {
      const providers = loadedPluginDefinitions.filter(({ api }) => api[hook]);
      if (providers.length > 1) {
        throw new Error(`Multiple providers for ${hook}: ${providers.map(({ meta }) => meta.name).join(", ")}`);
      }
    }
    await applyOnTasksRegistered({ plugins: loadedPluginDefinitions, tasks: initialTasks });
    await sendMessages(loadedPluginDefinitions);
  } catch (error) {
    return failPlugins(loadedPluginDefinitions, error);
  }

  // The idea is to proxy routes from all routers so you can use multiple
  // routers or route definitions to aggregate everything together.
  router = createPluginRouter(loadedPluginDefinitions);

  return { initialTasks, plugins: loadedPluginDefinitions, router };
}

async function loadConfiguredPlugins({
  cwd,
  initLoadApi,
  loadedPluginDefinitions,
  mode,
  outputDirectory,
  pluginDefinitions,
  renderComponent,
  renderComponentSync,
}: {
  cwd: string;
  initLoadApi: InitLoadApi;
  loadedPluginDefinitions: PluginDefinition[];
  mode: Mode;
  outputDirectory: string;
  pluginDefinitions: PluginOptions[];
  renderComponent: Render;
  renderComponentSync: RenderSync;
}) {
  const tasksToRun: Tasks = [];
  const services = {
    cwd, outputDirectory, renderComponent, renderComponentSync, initLoadApi, mode,
  };
  const groups: PluginInitializer[][] = [];
  for (const definitions of initializationGroups(pluginDefinitions)) {
    const group = await Promise.all(definitions.map(async (definition) => {
      const moduleTasks: Tasks = [];
      const pluginModule = definition.module || await loadPluginModule({
        cwd, initLoadApi, path: definition.path, tasks: moduleTasks,
      });
      return {
        meta: pluginModule.meta,
        async initialize() {
          const loaded = await importPlugin({
            ...services, pluginModule, options: definition.options,
          });
          loaded.plugin.moduleTasks = moduleTasks;
          return loaded;
        },
      };
    }));

    groups.push(group);
  }

  validatePlugins([...loadedPluginDefinitions, ...groups.flat()]);
  const configured = [...loadedPluginDefinitions];
  for (const group of groups) {
    // Keep registration and task order independent of completion order.
    for (const { plugin, tasks } of await initializeGroup(group, loadedPluginDefinitions)) {
      for (const task of plugin.moduleTasks ?? []) tasksToRun.push(task);
      for (const task of tasks) tasksToRun.push(task);
      addPluginDefinition(loadedPluginDefinitions, plugin);
      configured.push(plugin);
    }
  }
  broadcastOrder.set(loadedPluginDefinitions, configured);

  return tasksToRun;
}

function* initializationGroups(definitions: PluginOptions[]) {
  for (let start = 0; start < definitions.length;) {
    let end = start + 1;
    if (definitions[start].parallelInit) {
      while (definitions[end]?.parallelInit) end++;
    }
    yield definitions.slice(start, end);
    start = end;
  }
}

type PluginInitializer = {
  meta: Plugin["meta"];
  initialize(): Promise<LoadedPlugin>;
};

function dependenciesOf(meta: Plugin["meta"]) {
  return [...(meta.dependsOn ?? []), ...(meta.optionalDependencies ?? [])];
}

function validatePlugins(plugins: Pick<PluginDefinition, "meta">[]) {
  const names = new Set<string>();
  for (const { meta: { name } } of plugins) {
    if (names.has(name)) throw new Error(`Duplicate plugin name "${name}"`);
    names.add(name);
  }
  for (const { meta } of plugins) {
    for (const dependency of meta.dependsOn ?? []) {
      if (!names.has(dependency)) {
        throw new Error(`Plugin "${meta.name}" requires missing plugin "${dependency}"`);
      }
    }
  }
  getDependencyLayers(plugins);
}

export async function initializeRenderPlugins(
  definitions: [Plugin, Record<string, unknown>][],
  services: Pick<ImportPluginInput, "cwd" | "outputDirectory" | "initLoadApi">,
) {
  const group = definitions.map(([pluginModule, options]) => ({
    meta: pluginModule.meta,
    initialize: () => importPlugin({ ...services, pluginModule, options, mode: "production" }),
  }));
  validatePlugins(group);
  const initialized: PluginDefinition[] = [];
  try {
    return await initializeGroup(group, initialized);
  } catch (error) {
    return failPlugins(initialized, error);
  }
}

async function initializeGroup(group: PluginInitializer[], initialized: PluginDefinition[]) {
  if (group.length === 1) return [await group[0].initialize()];
  const pending = new Map<PluginInitializer, Promise<LoadedPlugin>>();
  // Schedule in dependency order, waiting only for each plugin's prerequisites.
  for (const layer of getDependencyLayers(group)) {
    for (const entry of layer) {
      const names = dependenciesOf(entry.meta);
      const dependencies = group.filter(({ meta }) => names.includes(meta.name));
      const ready = Promise.all(dependencies.map((dep) => pending.get(dep)!));
      pending.set(entry, ready.then(() => entry.initialize()));
    }
  }
  const work = group.map((entry) => pending.get(entry)!);
  try {
    return await Promise.all(work);
  } catch (error) {
    for (const result of await Promise.allSettled(work)) {
      if (result.status === "fulfilled") initialized.push(result.value.plugin);
    }
    throw error;
  }
}

function addInitialImportedPlugins(
  loadedPluginDefinitions: PluginDefinition[],
  initialImportedPlugins: LoadedPlugin[],
) {
  let initialTasks: Tasks = [];

  initialImportedPlugins.forEach(({ plugin, tasks }) => {
    loadedPluginDefinitions.push(plugin);
    initialTasks = initialTasks.concat(plugin.moduleTasks || [], tasks);
  });

  return initialTasks;
}

function createPluginRenderers(
  plugins: PluginDefinition[],
  getMatchRoute: () => MatchRoute,
) {
  const renderComponent: Render = ({
    componentName,
    htmlInput,
    context,
    props,
  }) =>
    applyRenderComponents({
      componentName,
      htmlInput,
      props,
      context,
      plugins,
      matchRoute: getMatchRoute(),
    });

  const renderComponentSync: RenderSync = ({
    componentName,
    htmlInput,
    context,
    props,
  }) =>
    applyRenderComponentsSync({
      componentName,
      htmlInput,
      props,
      context,
      plugins,
      matchRoute: getMatchRoute(),
    });

  return { renderComponent, renderComponentSync };
}

function addPluginDefinition(
  loadedPluginDefinitions: PluginDefinition[],
  plugin: PluginDefinition,
) {
  const dependsOn = dependenciesOf(plugin.meta);
  const dependencyIndex = loadedPluginDefinitions.findIndex(
    ({ meta: { name } }) => dependsOn.includes(name),
  );

  // If there are dependencies, make sure the plugin is evaluated last
  if (dependencyIndex < 0) {
    loadedPluginDefinitions.unshift(plugin);
  } else {
    loadedPluginDefinitions.push(plugin);
  }
}

function createPluginRouter(plugins: PluginDefinition[]): PluginRouter {
  const multiple = plugins.filter(({ api }) => api.getAllRoutes || api.matchRoute).length > 1;
  let owners: Map<string, string> | undefined;
  return {
    async getAllRoutes(options?: {
      buildDiagnostics?: BuildDiagnostics;
      routeConcurrency?: number;
    }) {
      const discovered = new Map<string, string>();
      const result = await applyGetAllRoutes({ plugins, options, owners: discovered });
      if (multiple) owners = discovered;
      return result;
    },
    matchRoute(
      url: string,
      buildDiagnostics?: BuildDiagnostics,
    ): Promise<Route | undefined> {
      return applyMatchRoutes({
        buildDiagnostics, plugins, url, declaredBy: owners?.get(routeKey(url)),
      });
    },
  };
}

async function loadPluginModule({
  cwd,
  initLoadApi,
  path,
  tasks,
}: {
  cwd: string;
  initLoadApi: InitLoadApi;
  path: string;
  tasks: Tasks;
}): Promise<Plugin> {
  const exports = await initLoadApi(tasks).module<{
    default?: Plugin;
    plugin?: Plugin;
  }>({
    path: await resolvePluginPath(cwd, path),
    type: "plugins",
  });
  const pluginModule = exports.plugin || exports.default;

  if (!pluginModule) {
    throw new Error(`Failed to load plugin from ${path}`);
  }

  return pluginModule;
}

async function resolvePluginPath(cwd: string, path: string) {
  if (
    ["file:", "http://", "https://"].some((prefix) =>
      path.startsWith(prefix),
    ) ||
    path.startsWith("/")
  ) {
    return path;
  }

  const { join } = await import("node:path");
  return join(cwd, path);
}

type ImportPluginInput = {
  cwd: string;
  pluginModule: Plugin;
  options: Record<string, unknown>;
  outputDirectory: string;
  renderComponent?: Render;
  renderComponentSync?: RenderSync;
  initLoadApi: InitLoadApi;
  mode: Mode;
};

async function importPlugin(input: ImportPluginInput): Promise<LoadedPlugin> {
  const tasks: Tasks = [];
  const api = await initPluginApi(input, tasks);

  return {
    plugin: {
      meta: input.pluginModule.meta,
      api,
      context: api.initPluginContext ? await api.initPluginContext() : {},
      moduleTasks: [],
      tasks,
    },
    tasks,
  };
}

async function initPluginApi(
  {
    cwd,
    pluginModule,
    options,
    outputDirectory,
    renderComponent,
    renderComponentSync,
    initLoadApi,
    mode,
  }: ImportPluginInput,
  tasks: Tasks,
) {
  return await pluginModule.init({
    cwd,
    mode,
    options: options || {},
    outputDirectory,
    renderComponent: renderComponent || (() => Promise.resolve("")),
    renderComponentSync: renderComponentSync || (() => ""),
    load: initLoadApi(tasks),
  });
}

async function sendMessages(plugins: PluginDefinition[]) {
  const messageSenders = plugins
    .map(({ api, context }) => [api.sendMessages, context])
    .filter(Boolean);
  const send = createSend(plugins);

  for await (const [sendMessagesFn, pluginContext] of messageSenders) {
    if (sendMessagesFn) {
      // @ts-expect-error It's not clear how to type context
      await sendMessagesFn({ send, pluginContext });
    }
  }
}

async function preparePlugins(plugins: PluginDefinition[]) {
  const send = createSend(plugins);
  return await runLifecycleHooksInDependencyLayers({
    getHook: ({ api }) => api.prepareBuild,
    plugins,
    runHook: async (prepareBuild, pluginContext) =>
      await prepareBuild({ send, pluginContext }),
  });
}

async function finishPlugins(
  plugins: PluginDefinition[],
  routeOutputs?: ReadonlyMap<string, boolean | undefined>,
  phase: "finishBuild" | "afterWrite" = "finishBuild",
) {
  const send = createSend(plugins);
  return await runLifecycleHooksInDependencyLayers({
    getHook: ({ api }) => api[phase],
    plugins,
    runHook: async (finishBuild, pluginContext) =>
      await finishBuild({ send, pluginContext, routeOutputs }),
  });
}

const cleaned = new WeakSet<PluginDefinition>();

async function cleanUpPlugins(plugins: PluginDefinition[], routes: Routes) {
  const failures: Error[] = [];
  for (const plugin of getDependencyLayers(plugins).flat().reverse()) {
    if (!plugin.api.cleanUp || cleaned.has(plugin)) continue;
    cleaned.add(plugin);
    try {
      await plugin.api.cleanUp({ routes, pluginContext: plugin.context });
    } catch (cause) {
      failures.push(new Error(`Cleanup failed for plugin "${plugin.meta.name}"`, { cause }));
    }
  }
  if (failures.length) throw new AggregateError(failures, "Plugin cleanup failed");
}

async function failPlugins(plugins: PluginDefinition[], error: unknown, routes: Routes = {}): Promise<never> {
  try {
    await cleanUpPlugins(plugins, routes);
  } catch (cleanupError) {
    console.error("Additional error during plugin cleanup", cleanupError);
  }
  throw error;
}

async function applyPlugins({
  buildDiagnostics,
  plugins,
  url,
  route,
  initialContext,
  matchRoute,
}: {
  buildDiagnostics?: BuildDiagnostics;
  route: Route;
  plugins: PluginDefinition[];
  url: string;
  initialContext?: Context;
  matchRoute: MatchRoute;
}) {
  const send = createSend(plugins);
  const context = {
    ...initialContext,
    ...(await applyPrepareContext({
      plugins,
      send,
      route,
      url,
    })),
  };

  const { tasks } = await applyBeforeEachRenders({
    context,
    matchRoute,
    plugins,
    route,
    send,
    url,
  });
  await applyOnTasksRegistered({ plugins, tasks });

  const markup = await applyRenderLayouts({
    buildDiagnostics,
    context,
    plugins,
    route,
    send,
    url,
    matchRoute,
  });

  return {
    markup: await applyAfterEachRenders({
      context,
      markup,
      plugins,
      route,
      send,
      url,
    }),
    tasks,
  };
}

async function applyGetAllRoutes({
  plugins,
  options,
  owners,
}: {
  plugins: PluginDefinition[];
  options?: { buildDiagnostics?: BuildDiagnostics; routeConcurrency?: number };
  owners: Map<string, string>;
}) {
  let allRoutes: Record<string, Route> = {};
  let allTasks: Tasks = [];

  for (const { api, context, meta } of plugins) {
    if (!api.getAllRoutes) continue;
    const { routes, tasks } = await api.getAllRoutes({ ...options, pluginContext: context });
    for (const key of Object.keys(routes)) {
      const url = routeKey(key);
      const owner = owners.get(url);
      if (owner !== undefined) throw routeCollision(url, owner, meta.name);
      owners.set(url, meta.name);
    }
    allRoutes = { ...allRoutes, ...routes };
    allTasks = allTasks.concat(tasks);
  }

  return { routes: allRoutes, tasks: allTasks };
}

function routeKey(url: string) {
  return "/" + url.replace(/^\/+|\/+$/g, "");
}

function routeCollision(url: string, first: string, second: string) {
  return new Error(`Route collision at "${url}" between plugins "${first}" and "${second}"`);
}

async function applyMatchRoutes({
  buildDiagnostics,
  plugins,
  url,
  declaredBy,
}: {
  buildDiagnostics?: BuildDiagnostics;
  plugins: PluginDefinition[];
  url: string;
  declaredBy?: string;
}) {
  let match: Route | undefined;
  let owner: string | undefined;
  for (const { api, context, meta } of plugins) {
    if (!api.matchRoute) continue;
    const route = await api.matchRoute(url, context, buildDiagnostics);
    if (!route) continue;
    if (declaredBy !== undefined && declaredBy !== meta.name) {
      throw routeCollision(url, declaredBy, meta.name);
    }
    if (owner !== undefined) throw routeCollision(url, owner, meta.name);
    owner = meta.name;
    match = route;
  }
  return match;
}

async function applyPrepareContext({
  plugins,
  route,
  send,
  url,
}: {
  plugins: PluginDefinition[];
  route: Route;
  send: Send;
  url: string;
}) {
  let context = {};
  const prepareContexts = plugins
    .map(
      ({ api, context }) => api.prepareContext && [api.prepareContext, context],
    )
    .filter(Boolean);

  // @ts-expect-error Figure out the right type for this
  for await (const [prepareContext, pluginContext] of prepareContexts) {
    const ret = await prepareContext({ send, route, url, pluginContext });

    if (ret?.context) {
      context = { ...context, ...ret.context };
    }
  }

  return context;
}

async function applyBeforeEachRenders({
  context,
  matchRoute,
  plugins,
  route,
  send,
  url,
}: {
  context: Context;
  matchRoute: MatchRoute;
  plugins: PluginDefinition[];
  route: Route;
  send: Send;
  url: string;
}) {
  let tasks: Tasks = [];
  const beforeEachRenders = plugins
    .map(({ api }) => api.beforeEachRender)
    .filter(Boolean);

  for await (const beforeEachRender of beforeEachRenders) {
    const tasksToAdd =
      // @ts-expect-error We know beforeEachRender should be defined by now
      await beforeEachRender({ context, matchRoute, route, send, url });

    if (tasksToAdd) {
      tasks = tasks.concat(tasksToAdd);
    }
  }

  return { tasks };
}

async function applyRenderComponents({
  buildDiagnostics,
  componentName,
  htmlInput,
  props,
  context,
  plugins,
  matchRoute,
}: {
  buildDiagnostics?: BuildDiagnostics;
  componentName?: string;
  htmlInput?: string;
  context?: Context;
  props?: Context;
  plugins: PluginDefinition[];
  matchRoute: MatchRoute;
}) {
  const provider = plugins.find(({ api }) => api.renderComponent);
  if (!provider?.api.renderComponent) return "";
  return provider.api.renderComponent({
    buildDiagnostics, componentName, htmlInput, context: context ?? {}, props: props ?? {},
    matchRoute, pluginContext: provider.context,
  });
}

function applyRenderComponentsSync({
  buildDiagnostics,
  componentName,
  htmlInput,
  props,
  context,
  plugins,
  matchRoute,
}: {
  buildDiagnostics?: BuildDiagnostics;
  componentName?: string;
  htmlInput?: string;
  context?: Context;
  props?: Context;
  plugins: PluginDefinition[];
  matchRoute: MatchRoute;
}) {
  const provider = plugins.find(({ api }) => api.renderComponentSync);
  if (!provider?.api.renderComponentSync) return "";
  return provider.api.renderComponentSync({
    buildDiagnostics, componentName, htmlInput, context: context ?? {}, props: props ?? {},
    matchRoute, pluginContext: provider.context,
  });
}

async function applyRenderLayouts({
  buildDiagnostics,
  context,
  plugins,
  route,
  send,
  url,
  matchRoute,
}: {
  buildDiagnostics?: BuildDiagnostics;
  context: Context;
  plugins: PluginDefinition[];
  route: Route;
  send: Send;
  url: string;
  matchRoute: MatchRoute;
}) {
  const provider = plugins.find(({ api }) => api.renderLayout);
  if (!provider?.api.renderLayout) return "";
  return provider.api.renderLayout({
    buildDiagnostics, context, route, send, url, matchRoute, pluginContext: provider.context,
  });
}

async function applyOnTasksRegistered({
  plugins,
  tasks,
}: {
  plugins: PluginDefinition[];
  tasks: Tasks;
}) {
  const send = createSend(plugins);
  const tasksRegistered = plugins
    .map(({ api }) => api.onTasksRegistered)
    .filter(Boolean);

  for await (const cb of tasksRegistered) {
    if (cb) {
      await cb({ send, tasks });
    }
  }
}

async function applyAfterEachRenders({
  context,
  markup,
  plugins,
  route,
  send,
  url,
}: {
  context: Context;
  markup: string;
  plugins: PluginDefinition[];
  route: Route;
  send: Send;
  url: string;
}) {
  const afterEachRenders = plugins
    .map(({ api }) => api.afterEachRender)
    .filter(Boolean);
  for await (const afterEachRender of afterEachRenders) {
    // TODO: Later on this should be able to create new tasks to run
    // @ts-expect-error We know afterEachRender should be defined by now
    const { markup: updatedMarkup } = await afterEachRender({
      context,
      markup,
      route,
      send,
      url,
    });

    markup = updatedMarkup;
  }

  return markup;
}

function createSend(plugins: PluginDefinition[]) {
  const send: Send = async (pluginName, message) => {
    if (pluginName === "*") {
      return await sendToAllPlugins({ plugins: broadcastOrder.get(plugins) ?? plugins, message, send });
    }

    return await sendToPlugin({ plugins, pluginName, message, send });
  };

  return send;
}

async function sendToAllPlugins({
  plugins,
  message,
  send,
}: {
  plugins: PluginDefinition[];
  message: Parameters<Send>[1];
  send: Send;
}) {
  DEBUG && console.log("Send to all", message);

  const messageResults = await drainAll(
    plugins.map((plugin) => notifyPlugin(plugin, message, send)),
  );
  const sends = messageResults.flatMap((reply) => reply?.send ?? []);
  const results = messageResults.flatMap((reply) =>
    reply?.result === undefined ? [] : [reply.result]
  );

  DEBUG && console.log("Send to all, received from plugins", sends, results);

  // TODO: What to do with sends triggered by messages? Maybe it would be
  // better to drop support for this and handle it otherwise?
  await relayBroadcastMessages({ plugins, messages: sends });

  return results;
}

async function notifyPlugin(
  plugin: PluginDefinition,
  message: Parameters<Send>[1],
  send: Send,
) {
  const { api, context: pluginContext } = plugin;

  if (!api.onMessage) {
    return;
  }

  const payload = await api.onMessage({
    message,
    pluginContext,
    send,
  });

  plugin.context = {
    ...pluginContext,
    ...payload?.pluginContext,
  };

  return payload;
}

async function relayBroadcastMessages({
  plugins,
  messages,
}: {
  plugins: PluginDefinition[];
  messages: Parameters<Send>[1][];
}) {
  await drainAll(
    messages.map((message) =>
      drainAll(plugins.map((plugin) => relayMessage(plugin, message))),
    ),
  );
}

async function relayMessage(
  plugin: PluginDefinition,
  message: Parameters<Send>[1],
) {
  const { api } = plugin;

  if (!api.onMessage) {
    return;
  }

  // @ts-expect-error Preserve the legacy relayed message shape.
  const payload = await api.onMessage({ message });

  plugin.context = {
    ...plugin.context,
    ...payload?.pluginContext,
  };
}

async function sendToPlugin({
  plugins,
  pluginName,
  message,
  send,
}: {
  plugins: PluginDefinition[];
  pluginName: string;
  message: Parameters<Send>[1];
  send: Send;
}) {
  const foundPlugin = plugins.find(({ meta: { name } }) => pluginName === name);

  if (isPingMessage(message)) {
    return Boolean(foundPlugin);
  }

  const plugin = requireMessagePlugin(foundPlugin, pluginName);
  const payload = await plugin.api.onMessage({
    message,
    pluginContext: plugin.context,
    send,
  });

  applyPluginContext(plugin, payload?.pluginContext);

  return payload?.result;
}

function isPingMessage(message: Parameters<Send>[1]) {
  return message.type === "ping";
}

function requireMessagePlugin(
  plugin: PluginDefinition | undefined,
  pluginName: string,
) {
  if (!plugin) {
    throw new Error(
      `Tried to send a plugin (${pluginName}) that does not exist`,
    );
  }

  if (!plugin.api.onMessage) {
    throw new Error(`Plugin ${pluginName} does not have an onMessage handler`);
  }

  return plugin as PluginDefinition & {
    api: PluginDefinition["api"] & {
      onMessage: NonNullable<PluginDefinition["api"]["onMessage"]>;
    };
  };
}

function applyPluginContext(
  plugin: PluginDefinition,
  pluginContext: Context | undefined,
) {
  plugin.context = {
    ...plugin.context,
    ...pluginContext,
  };
}

async function runLifecycleHooksInDependencyLayers<T>({
  getHook,
  plugins,
  runHook,
}: {
  getHook(
    plugin: PluginDefinition,
  ): ((args: any) => Promise<Tasks | void> | Tasks | void) | undefined;
  plugins: PluginDefinition[];
  runHook(
    hook: (args: any) => Promise<Tasks | void> | Tasks | void,
    pluginContext: Context,
  ): Promise<Tasks | void>;
}) {
  let tasks: Tasks = [];

  // A plugin without this hook can still link two transitive dependencies.
  for (const layer of getDependencyLayers(plugins)) {
    const layerTasks = await drainAll(
      layer.map(async (plugin) => {
        const hook = getHook(plugin);

        if (!hook) {
          return;
        }

        return await runHook(hook, plugin.context);
      }),
    );

    for (const tasksToAdd of layerTasks) {
      if (tasksToAdd) {
        tasks = tasks.concat(tasksToAdd);
      }
    }
  }

  return tasks;
}

function getDependencyLayers<T extends Pick<PluginDefinition, "meta">>(plugins: T[]) {
  const remaining = [...plugins];
  const layers: T[][] = [];
  const pluginNames = new Set(plugins.map(({ meta }) => meta.name));

  while (remaining.length) {
    const ready = remaining.filter(({ meta }) =>
      dependenciesOf(meta).every(
        (dependencyName) =>
          !pluginNames.has(dependencyName) ||
          !remaining.some(({ meta }) => meta.name === dependencyName),
      ),
    );

    if (!ready.length) {
      throw new Error(
        `Plugin dependency cycle blocks ${remaining
          .map(({ meta }) => meta.name)
          .join(", ")}`,
      );
    }

    layers.push(ready);

    for (const plugin of ready) {
      remaining.splice(remaining.indexOf(plugin), 1);
    }
  }

  return layers;
}

export {
  applyMatchRoutes,
  applyPlugins,
  cleanUpPlugins,
  createSend,
  failPlugins,
  finishPlugins,
  importPlugin,
  importPlugins,
  preparePlugins,
};
