import assert from "node:assert/strict";
import test from "node:test";
import type { Route } from "../../types.ts";
import { plugin } from "./mod.ts";
import { deserializeRoutes, serializeRoutes } from "./routeManifest.ts";

test("compact manifests share nested indexes and round-trip legacy route data", () => {
  const items = [{ slug: "hello", content: "shared article" }];
  const article = {
    layout: "Page",
    parentDataSources: { items, title: "News" },
    context: { reference: { id: 0 } },
  };
  const routes = {
    news: { layout: "News", routes: { hello: article } },
    "news/hello": article,
  };
  const json = serializeRoutes(routes);
  assert.equal(json.split("shared article").length, 2);
  const decoded = deserializeRoutes(json);
  assert.deepEqual(decoded, routes);
  assert.equal(decoded.news.routes?.hello.parentDataSources?.items,
    decoded["news/hello"].parentDataSources?.items);
  assert.deepEqual(deserializeRoutes(JSON.stringify(routes)), routes);
});

test("config router returns undefined for an unmatched route", async () => {
  const routes: Record<string, Route> = {
    "/": { layout: "Home", context: {} },
    docs: { layout: "Docs", routes: { guide: { layout: "Guide" } } },
  };
  const api = await plugin.init({
    cwd: process.cwd(),
    load: {
      dir: async () => [],
      json: async <T>() => routes as T,
      module: async () => {
        throw new Error("No data source module should be loaded");
      },
      textFile: async () => "",
      textFileSync: () => "",
    },
    mode: "development",
    options: {
      dataSourcesPath: "",
      emitAllRoutes: false,
      routesPath: "routes.json",
    },
    outputDirectory: "",
    renderComponent: async () => "",
    renderComponentSync: () => "",
  });
  const context = await api.initPluginContext?.();

  assert.ok(api.matchRoute);
  assert.ok(context);
  assert.equal(await api.matchRoute("/missing", context), undefined);
  assert.equal((await api.matchRoute("/", context))?.layout, "Home");
  assert.ok(api.routeExists && api.getAllRoutes);
  assert.equal(api.routeExists("/", context), undefined);
  await api.getAllRoutes({ pluginContext: context });
  assert.equal(api.routeExists("/", context), true);
  assert.equal(api.routeExists("docs/guide", context), true);
  assert.equal(api.routeExists("/docs/guide/", context), true);
  assert.equal(api.routeExists("/docs/missing/", context), false);
  assert.equal(api.routeExists("constructor", context), false);
  context.dynamicRoutes.push("docs/guide");
  assert.equal(api.routeExists("/docs/guide/", context), undefined);
});
