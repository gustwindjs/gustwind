import * as path from "node:path";
import { raw } from "../../htmlisp/utilities/rawHtml.ts";
import { expandRoutes } from "../utilities/expandRoutes.ts";
import { flattenRoutes } from "../utilities/flattenRoutes.ts";
import { serializeRoutes } from "./routeManifest.ts";
import { matchRoute } from "../utilities/matchRoute.ts";
import { getDataSourceContext } from "../utilities/getDataSourceContext.ts";
import { trim } from "../../utilities/string.ts";
import type {
  BuildDiagnostics,
  DataSources,
  DataSourcesModule,
  LoadApi,
  Plugin,
  PluginApi,
  Render,
  RenderSync,
  Route,
} from "../../types.ts";

type Routes = Record<string, Route>;
type ConfigRouterOptions = {
  reuseBeforeMatch?: boolean;
  dataSourcesPath: string;
  memoizeDataSources?: boolean;
  routesPath: string;
  emitAllRoutes: boolean | "compact";
};
type ConfigRouterContext = {
  expandedRoutes?: Routes;
  production: boolean;
  dataSourceCache?: Map<string, Promise<unknown>>;
  routes: Routes;
  dataSources: DataSources;
  dynamicRoutes: string[];
};
type ConfigRouterServices = {
  cwd: string;
  dataSourcesPath: string;
  load: LoadApi;
  memoizeDataSources: boolean;
  outputDirectory: string;
  renderComponent: Render;
  renderComponentSync: RenderSync;
  routesPath: string;
};

const plugin: Plugin<ConfigRouterOptions, ConfigRouterContext> = {
  meta: {
    name: "config-router-plugin",
    description: "${name} implements a configuration based router.",
    dependsOn: [],
  },
  init(
    {
      cwd,
      mode,
      outputDirectory,
      options: { dataSourcesPath, memoizeDataSources, routesPath, emitAllRoutes, reuseBeforeMatch },
      load,
      renderComponent,
      renderComponentSync,
    },
  ) {
    const services: ConfigRouterServices = {
      cwd,
      dataSourcesPath,
      load,
      memoizeDataSources: memoizeDataSources ?? false,
      outputDirectory,
      renderComponent,
      renderComponentSync,
      routesPath,
    };

    return {
      usesExpandedRoutes: mode === "production",
      initPluginContext: () => initConfigRouterContext(services, mode === "production"),
      getAllRoutes: ({ buildDiagnostics, pluginContext, routeConcurrency }) =>
        getConfigRouterRoutes({
          buildDiagnostics,
          emitAllRoutes,
          outputDirectory,
          pluginContext,
          routeConcurrency,
        }).catch((cause) => { throw routeError(cause, services, "route discovery"); }),
      canReuseBeforeMatch: (url, context) =>
        reuseBeforeMatch === true && !context.dataSourceCache &&
        !context.dynamicRoutes.includes(trim(url, "/")),
      routeExists: (url, context) => {
        const key = trim(url, "/") || "/";
        if (!context.expandedRoutes || context.dynamicRoutes.includes(key)) return undefined;
        return Object.hasOwn(context.expandedRoutes, key) && Boolean(context.expandedRoutes[key].layout);
      },
      matchRoute: (url: string, pluginContext, buildDiagnostics) =>
        matchConfigRoute(url, pluginContext, buildDiagnostics).catch((cause) => {
          throw routeError(cause, services, url);
        }),
      onMessage: ({ message, pluginContext }) =>
        handleConfigRouterMessage({ message, pluginContext, services }),
    };
  },
};

function routeError(cause: unknown, services: ConfigRouterServices, location: string) {
  const { routesPath, dataSourcesPath } = services;
  return new Error(`Failed at ${location}. Check ${routesPath} and the data source operations` +
    `${dataSourcesPath ? ` in ${dataSourcesPath}` : ""}: ${String(cause)}`, { cause });
}

async function initConfigRouterContext(services: ConfigRouterServices, production: boolean) {
  const [routes, dataSources] = await Promise.all([
    loadRoutes(services),
    loadDataSources(services),
  ]);

  return {
    production,
    routes,
    dataSources,
    dataSourceCache: services.memoizeDataSources ? new Map() : undefined,
    dynamicRoutes: [],
  };
}

async function getConfigRouterRoutes(
  {
    emitAllRoutes,
    buildDiagnostics,
    outputDirectory,
    pluginContext,
    routeConcurrency,
  }: {
    emitAllRoutes: ConfigRouterOptions["emitAllRoutes"];
    buildDiagnostics?: BuildDiagnostics;
    outputDirectory: string;
    pluginContext: ConfigRouterContext;
    routeConcurrency?: number;
  },
) {
  const routes = await getAllRoutes(
    pluginContext.routes,
    pluginContext.dataSources,
    routeConcurrency,
    withPluginDataSourceCache(pluginContext, buildDiagnostics),
  );
  // Match the declared parent layout, not a subtree of generated pages.
  // Children remain directly addressable in the flattened production map.
  const declared = flattenRoutes(pluginContext.routes);
  const flat = { ...routes };
  for (const [key, route] of Object.entries(declared)) {
    if (Object.hasOwn(flat, key)) flat[key] = route;
  }
  pluginContext.expandedRoutes = flat;

  return {
    routes: pluginContext.production ? flat : routes,
    tasks: emitAllRoutes ? [createAllRoutesTask(outputDirectory, routes, emitAllRoutes)] : [],
  };
}

function createAllRoutesTask(outputDirectory: string, routes: Routes, format: true | "compact") {
  return {
    type: "writeTextFile" as const,
    payload: {
      outputDirectory,
      file: "routes.json",
      data: format === "compact" ? serializeRoutes(routes) : JSON.stringify(routes),
    },
  };
}

async function matchConfigRoute(
  url: string,
  pluginContext: ConfigRouterContext,
  buildDiagnostics?: BuildDiagnostics,
) {
  const key = trim(url, "/") || "/";
  if (pluginContext.dynamicRoutes.includes(key)) {
    return;
  }

  const expanded = pluginContext.production && pluginContext.expandedRoutes;
  const route = expanded
    ? (Object.hasOwn(expanded, key) ? expanded[key] : undefined)
    : await matchRoute(pluginContext.routes, url, pluginContext.dataSources);

  if (!route) {
    return;
  }

  const parent = observeCollections(route.parentDataSources, buildDiagnostics?.observeCollection);
  const context = await getDataSourceContext(
    parent,
    route.dataSources,
    pluginContext.dataSources,
    Number.POSITIVE_INFINITY,
    withPluginDataSourceCache(pluginContext, buildDiagnostics),
  );

  return {
    ...route,
    ...(parent ? { parentDataSources: parent } : {}),
    context: { ...parent, ...route.context, ...context },
  };
}

// Passing an array through context spreads is cheap. Only reading its contents
// (including length, iteration and enumeration) makes the page a consumer.
function observeCollections(parent: Route["parentDataSources"], observe?: (key: string) => void) {
  if (!parent || !observe) return parent;
  return Object.fromEntries(Object.entries(parent).map(([name, value]) => {
    if (!Array.isArray(value)) return [name, value];
    let read = false;
    function mark() {
      if (!read) observe!(name);
      read = true;
    }
    return [name, new Proxy(value, {
      get(target, key, receiver) {
        if (key !== "then" && key !== "utility") mark();
        return Reflect.get(target, key, receiver);
      },
      has(target, key) {
        mark();
        return Reflect.has(target, key);
      },
      ownKeys(target) {
        mark();
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        mark();
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    })];
  }));
}

function withPluginDataSourceCache(
  pluginContext: ConfigRouterContext,
  buildDiagnostics?: BuildDiagnostics,
): BuildDiagnostics | undefined {
  if (buildDiagnostics?.dataSourceCache || !pluginContext.dataSourceCache) {
    return buildDiagnostics;
  }

  return {
    ...buildDiagnostics,
    dataSourceCache: pluginContext.dataSourceCache,
  };
}

async function handleConfigRouterMessage(
  {
    message,
    pluginContext,
    services,
  }: {
    message: Parameters<
      NonNullable<PluginApi<ConfigRouterContext>["onMessage"]>
    >[0]["message"];
    pluginContext: ConfigRouterContext;
    services: ConfigRouterServices;
  },
) {
  return await handleConfigRouterMessagePayload(
    message,
    pluginContext,
    services,
  );
}

async function handleConfigRouterMessagePayload(
  message: Parameters<
    NonNullable<PluginApi<ConfigRouterContext>["onMessage"]>
  >[0]["message"],
  pluginContext: ConfigRouterContext,
  services: ConfigRouterServices,
) {
  const { type, payload } = message;

  if (type === "addDynamicRoute") {
    addDynamicRoute(pluginContext, payload.path);
    return;
  }

  if (type !== "fileChanged") {
    return;
  }

  return await handleConfigRouterFileChange(payload, services);
}

function addDynamicRoute(
  pluginContext: ConfigRouterContext,
  routePath: string,
) {
  if (!pluginContext.dynamicRoutes.includes(routePath)) {
    // TODO: Figure out why returning a concat doesn't patch the
    // state correctly (lifecycle issue?)
    pluginContext.dynamicRoutes.push(routePath);
  }
}

async function handleConfigRouterFileChange(
  payload: { type: string },
  services: ConfigRouterServices,
) {
  switch (payload.type) {
    case "routes":
      return {
        send: [{ type: "reloadPage" as const, payload: undefined }],
        pluginContext: { routes: await loadRoutes(services), expandedRoutes: undefined },
      };
    case "dataSources":
      return {
        send: [{ type: "reloadPage" as const, payload: undefined }],
        pluginContext: { dataSources: await loadDataSources(services), expandedRoutes: undefined },
      };
    case "paths":
      return { send: [{ type: "reloadPage" as const, payload: undefined }] };
  }
}

function loadRoutes(services: ConfigRouterServices) {
  return services.load.json<Routes>({
    path: path.join(services.cwd, services.routesPath),
    type: "routes",
  });
}

async function loadDataSources(services: ConfigRouterServices) {
  return services.dataSourcesPath
    ? (await services.load.module<DataSourcesModule>({
      path: path.join(services.cwd, services.dataSourcesPath),
      type: "dataSources",
    })).init({
      load: services.load,
      render: services.renderComponent,
      renderRaw: raw,
      renderSync: services.renderComponentSync,
    })
    : {};
}

async function getAllRoutes(
  routes: Routes,
  dataSources: DataSources,
  routeConcurrency?: number,
  buildDiagnostics?: BuildDiagnostics,
) {
  const allRoutes = await expandRoutes({
    routes,
    buildDiagnostics,
    dataSources,
    routeConcurrency,
  });

  return flattenRoutes(allRoutes);
}

export { plugin };
export { deserializeRoutes } from "./routeManifest.ts";
