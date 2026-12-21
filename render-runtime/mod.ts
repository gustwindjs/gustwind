import {
  applyPlugins,
  failPlugins,
  importPlugins,
  initializeRenderPlugins,
  preparePlugins,
} from "../gustwind-utilities/plugins.ts";
import { initLoadApi as initMemoryLoadApi } from "../load-adapters/memory.ts";
import type { InitLoadApi, LoadedPlugin, Plugin, Tasks } from "../types.ts";

type PluginDefinition = [Plugin, Record<string, unknown>];
type RenderFn = (
  pathname: string,
  initialContext: Record<string, unknown>,
) => Promise<{
  markup: string;
  tasks: Tasks;
}>;

async function initRender(
  initialPlugins: PluginDefinition[],
): Promise<RenderFn>;
async function initRender(
  initLoadApi: InitLoadApi,
  initialPlugins: PluginDefinition[],
): Promise<RenderFn>;
async function initRender(
  initLoadApiOrInitialPlugins: InitLoadApi | PluginDefinition[],
  maybeInitialPlugins?: PluginDefinition[],
) {
  const initLoadApi = Array.isArray(initLoadApiOrInitialPlugins)
    ? initMemoryLoadApi
    : initLoadApiOrInitialPlugins;
  const initialPlugins = Array.isArray(initLoadApiOrInitialPlugins)
    ? initLoadApiOrInitialPlugins
    : maybeInitialPlugins;

  if (!initialPlugins) {
    throw new Error("Missing initial plugins");
  }

  return await createRender({
    cwd: "",
    outputDirectory: "",
    initLoadApi,
    initialImportedPlugins: await initializeRenderPlugins(initialPlugins, {
      cwd: "", outputDirectory: "", initLoadApi,
    }),
  });
}

async function createRender(
  {
    cwd,
    outputDirectory,
    initLoadApi,
    initialImportedPlugins,
  }: {
    cwd: string;
    outputDirectory: string;
    initLoadApi: InitLoadApi;
    initialImportedPlugins: LoadedPlugin[];
  },
) {
  const { plugins, router, messageTasks } = await importPlugins({
    cwd,
    initialImportedPlugins,
    pluginDefinitions: [],
    initLoadApi,
    outputDirectory,
    mode: "production",
  });
  const prepareTasks = await preparePlugins(plugins).catch((error) => failPlugins(plugins, error));
  const { tasks: initialTasks } = await router.getAllRoutes().catch((error) => failPlugins(plugins, error));
  const startupTasks = messageTasks.concat(prepareTasks, initialTasks);

  return async function render(
    pathname: string,
    initialContext: Record<string, unknown>,
  ) {
    const matched = await router.matchRoute(pathname);

    if (matched) {
      const { markup, tasks: routeTasks } = await applyPlugins({
        plugins,
        url: pathname,
        route: matched,
        initialContext,
        matchRoute: router.matchRoute,
      });

      return { markup, tasks: startupTasks.concat(routeTasks) };
    }

    throw new Error(`Failed to render ${pathname}`);
  };
}

export { createRender, initRender };
export type { PluginDefinition, RenderFn };
