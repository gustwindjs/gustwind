import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createSend,
  finishPlugins,
  importPlugins,
  preparePlugins,
} from "./plugins.ts";
import type { PluginDefinition } from "./pluginsCore.ts";
import type { Plugin, PluginOptions, Tasks } from "../types.ts";
import { initRender } from "../render-runtime/mod.ts";
import { buildNode, initNodeRender } from "../gustwind-node/mod.ts";
import { initLoadApi } from "../load-adapters/node.ts";

function configured(modules: Plugin[], parallelInit = false) {
  return importPlugins({
    cwd: process.cwd(), mode: "production", outputDirectory: "", initLoadApi,
    pluginDefinitions: modules.map((module) => ({ module, options: {}, parallelInit })),
  });
}

function fixture(name: string, init: Plugin["init"], dependsOn: string[] = []): Plugin {
  return { meta: { name, description: name, dependsOn }, init };
}

test("task batches follow dependencies then configuration order despite asynchronous completion", async () => {
  const task = (name: string): Tasks => [{
    type: "writeTextFile", payload: { outputDirectory: "", file: name, data: name },
  }];
  const names = (tasks: Tasks) => tasks.map(({ payload }) => "file" in payload && payload.file);
  const plugin = (name: string, dependsOn: string[] = []) => fixture(name, () => {
    async function batch() {
      if (name === "first") await new Promise((resolve) => setImmediate(resolve));
      return task(name);
    }
    return { prepareBuild: batch, finishBuild: batch, afterWrite: batch };
  }, dependsOn);
  const { plugins } = await configured([plugin("child", ["first"]), plugin("first"), plugin("last")]);
  const expected = ["first", "last", "child"];
  assert.deepEqual(names(await preparePlugins(plugins)), expected);
  assert.deepEqual(names(await finishPlugins(plugins)), expected);
  assert.deepEqual(names(await finishPlugins(plugins, undefined, "afterWrite")), expected);

  const router = fixture("router", () => ({
    sendMessages: () => task("message"),
    prepareBuild: () => task("prepare"),
    getAllRoutes: () => ({ routes: { "/": { layout: "Page" } }, tasks: task("router") }),
    matchRoute: async () => ({ layout: "Page" }),
    initPluginContext: () => ({ name: "before" }),
    beforeEachRender: ({ pluginContext }) => task(String(pluginContext.name)),
    afterEachRender: ({ pluginContext }) => ({ markup: String(pluginContext.name) }),
  }));
  const render = await initRender([[router, {}]]);
  const { markup, tasks } = await render("/", {});
  assert.equal(markup, "before");
  assert.deepEqual(names(tasks), ["message", "prepare", "router", "before"]);
});

test("broadcast follow-ups receive context and send, with no recursive relay", async () => {
  const seen: string[] = [];
  const { plugins } = await configured([fixture("listener", () => ({
    initPluginContext: () => ({ value: "ready" }),
    async onMessage({ message, pluginContext, send }) {
      seen.push(message.type);
      if (message.type === "reloadPage") {
        assert.equal(pluginContext.value, "updated");
        assert.equal(await send("listener", { type: "ping", payload: undefined }), true);
      }
      return {
        pluginContext: { value: "updated" },
        send: [{ type: "reloadPage", payload: undefined }],
      };
    },
  }))]);
  await createSend(plugins)("*", { type: "getMeta", payload: undefined });
  assert.deepEqual(seen, ["getMeta", "reloadPage"]);
});

test("route conflicts identify the URL and both providers during discovery and matching", async () => {
  const route = { layout: "Page" };
  const routers = ["one", "two"].map((name) => fixture(name, () => ({
    getAllRoutes: () => ({ routes: { [name === "one" ? "docs" : "/docs/"]: route }, tasks: [] }),
    matchRoute: async () => route,
  })));
  const { router } = await configured(routers);
  await assert.rejects(router.getAllRoutes(), /collision.*\/docs.*one.*two/);
  await assert.rejects(router.matchRoute("/dynamic"), /collision.*\/dynamic.*two.*one/);
  await assert.rejects(initRender(routers.map((plugin) => [plugin, {}])), /collision.*\/docs.*one.*two/);
  const mixed = await configured([
    fixture("static", () => ({ getAllRoutes: () => ({ routes: { docs: route }, tasks: [] }) })),
    fixture("dynamic", () => ({ matchRoute: async () => route })),
  ]);
  await mixed.router.getAllRoutes();
  await assert.rejects(mixed.router.matchRoute("/docs/"), /collision.*docs.*static.*dynamic/);
});

test("each renderer hook has one owner; async and sync providers can differ", async () => {
  for (const hook of ["renderComponent", "renderComponentSync", "renderLayout"]) {
    const calls: string[] = [];
    const providers = ["one", "two"].map((name) => fixture(name, () => ({
      [hook]: () => "markup", cleanUp() { calls.push(name); },
    })));
    await assert.rejects(configured(providers), new RegExp(`${hook}.*two.*one`));
    assert.deepEqual(calls.sort(), ["one", "two"]);
  }
  const { plugins } = await configured([
    fixture("sync", () => ({ renderComponentSync: () => "sync" })),
    fixture("async", () => ({ renderComponent: async () => "async" })),
    fixture("caller", ({ renderComponent, renderComponentSync }) => ({
      async prepareBuild() {
        assert.equal(await renderComponent({}), "async");
        assert.equal(renderComponentSync({}), "sync");
      },
    })),
  ]);
  await preparePlugins(plugins);
});

test("partial initialization waits for successful siblings before rollback", async () => {
  const primary = new Error("init failed");
  for (const mode of ["serial", "parallel", "ssr"]) {
    const events: string[] = [];
    const modules = [
      fixture("base", () => ({ cleanUp() { events.push("base"); } })),
      fixture("child", async () => {
        await new Promise((resolve) => setImmediate(resolve));
        events.push("ready");
        return { cleanUp() { events.push("child"); } };
      }, ["base"]),
      fixture("failure", () => { throw primary; }),
    ];
    await assert.rejects(mode === "ssr"
      ? initRender(modules.map((plugin) => [plugin, {}]))
      : configured(modules, mode === "parallel"), (error) => error === primary);
    assert.deepEqual(events, ["ready", "child", "base"]);
  }
});

test("build rollback drains concurrent hooks, preserves the cause and continues cleanup", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "gustwind-cleanup-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const primary = new Error("prepare failed");
  const log = t.mock.method(console, "error", () => {});
  const events: string[] = [];
  const modules = [
    fixture("base", () => ({ cleanUp() { events.push("base"); } })),
    fixture("child", () => ({
      async prepareBuild() {
        await new Promise((resolve) => setImmediate(resolve));
        events.push("prepared");
      },
      async cleanUp() { events.push("child"); throw new Error("cleanup failed"); },
    }), ["base"]),
    fixture("failure", () => ({ prepareBuild() { throw primary; } }), ["base"]),
  ];
  await assert.rejects(buildNode({
    cwd, outputDirectory: "dist", incremental: false,
    pluginDefinitions: modules.map((module) => ({ module, options: {} })),
  }), (error) => error === primary);
  assert.deepEqual(events, ["prepared", "child", "base"]);
  assert.equal(log.mock.callCount(), 1);
  const report = log.mock.calls[0].arguments[1] as AggregateError;
  assert.match(report.errors[0].message, /child/);
});

test("builds clean up once after render, afterWrite or cleanup failures", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "gustwind-lifecycle-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const phase of ["render", "afterWrite", "cleanup", "success"]) {
    const events: string[] = [];
    const primary = new Error(phase);
    const route = { layout: "Page" };
    const modules = [
      fixture("router", () => ({
        getAllRoutes: () => ({ routes: { "/": route }, tasks: [] }),
        matchRoute: async () => route,
        cleanUp() { events.push("router"); },
      })),
      fixture("renderer", () => ({
        renderLayout() {
          if (phase === "render") throw primary;
          return "<html><body>ok</body></html>";
        },
        afterWrite() {
          if (phase === "afterWrite") throw primary;
        },
        cleanUp({ routes }) {
          assert.equal(routes["/"].layout, "Page");
          events.push("renderer");
          if (phase === "cleanup") throw primary;
        },
      }), ["router"]),
    ];
    const build = buildNode({
      cwd, outputDirectory: "dist", incremental: false,
      pluginDefinitions: modules.map((module) => ({ module, options: {} })),
    });
    if (phase === "success") await build;
    else if (phase === "cleanup") {
      await assert.rejects(build, (error) =>
        error instanceof AggregateError && error.errors[0].cause === primary
      );
    } else await assert.rejects(build, (error) => error === primary);
    assert.deepEqual(events, ["renderer", "router"]);
  }
});

test("build and render entry points reject invalid graphs before init", async () => {
  const started: string[] = [];
  function plugin(name: string, dependsOn?: string[], optionalDependencies?: string[]): Plugin {
    return {
      meta: { name, description: name, dependsOn, optionalDependencies },
      init() { started.push(name); return {}; },
    };
  }
  const cases: [Plugin[], RegExp][] = [
    [[plugin("a"), plugin("a")], /Duplicate plugin name "a"/],
    [[plugin("a", ["b"])], /"a" requires missing plugin "b"/],
    [[plugin("a", ["a"])], /cycle.*a/],
    [[plugin("a", ["b"]), plugin("b", [], ["a"])], /cycle.*a, b/],
  ];
  for (const [modules, error] of cases) {
    await assert.rejects(configured(modules), error);
    await assert.rejects(configured(modules, true), error);
    await assert.rejects(initRender(modules.map((module) => [module, {}])), error);
    await assert.rejects(initNodeRender({
      cwd: process.cwd(), initialPlugins: modules.map((module) => [module, {}]),
    }), error);
  }
  assert.deepEqual(started, []);
});

test("optional dependencies order parallel init and transitive afterWrite hooks only when present", async () => {
  const events: string[] = [];
  function plugin(name: string, optionalDependencies: string[]): Plugin {
    return {
      meta: { name, description: name, optionalDependencies },
      init() {
        events.push(name);
        if (name === "bridge") return {};
        return { async afterWrite() {
          if (name === "base") await Promise.resolve();
          events.push(`write:${name}`);
        } };
      },
    };
  }
  const { plugins } = await configured([
    plugin("child", ["bridge"]), plugin("bridge", ["base"]), plugin("base", ["missing"]),
  ], true);
  await finishPlugins(plugins, undefined, "afterWrite");
  assert.deepEqual(events, ["base", "bridge", "child", "write:base", "write:child"]);
});

test("broadcasts start concurrently and retain configuration order and falsy replies", async () => {
  const gate = Promise.withResolvers<void>();
  const replies = [false, 0, "", null, [], undefined];
  const { plugins } = await configured(replies.map((result, index) => ({
    meta: { name: `p${index}`, description: "responder" },
    init: () => ({
      async onMessage() {
        if (index === 0) await gate.promise;
        if (index === replies.length - 1) gate.resolve();
        return { result };
      },
    }),
  })));
  const send = createSend(plugins);
  const message = { type: "getMeta", payload: undefined } as const;
  assert.deepEqual(await send("*", message), [false, 0, "", null, []]);
  assert.equal(await send("p0", message), false);
  assert.equal(await send("unknown", { type: "ping", payload: undefined }), false);
  await assert.rejects(async () => await send("unknown", message), /unknown.*does not exist/);
});

test("parallel init respects dependencies, sequential barriers and task order", async () => {
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const definition = (name: string, dependsOn: string[] = [], parallelInit = true): PluginOptions => ({
    parallelInit,
    path: undefined as never,
    options: {},
    module: {
      meta: { name, description: name, dependsOn },
      init({ load }) {
        events.push(name);
        return {
          async initPluginContext() {
            if (name === "first") await gate.promise;
            if (name === "second") gate.resolve();
            await load.textFile(import.meta.filename);
            events.push(`${name}:ready`);
            return {};
          },
        };
      },
    },
  });
  const { initialTasks, plugins } = await importPlugins({
    cwd: process.cwd(), mode: "production", outputDirectory: "", initLoadApi,
    pluginDefinitions: [
      definition("first"), definition("second"), definition("child", ["first"]),
      definition("serial", [], false), definition("last"),
    ],
  });
  assert.ok(events.indexOf("second") < events.indexOf("first:ready"));
  assert.ok(events.indexOf("child") > events.indexOf("first:ready"));
  assert.ok(events.indexOf("serial") > events.indexOf("child:ready"));
  assert.ok(events.indexOf("last") > events.indexOf("serial:ready"));
  assert.equal(initialTasks.length, 5);
  for (const [index, name] of ["first", "second", "child", "serial", "last"].entries()) {
    assert.equal(initialTasks[index], plugins.find((p) => p.meta.name === name)?.tasks[0]);
  }
});

function createPluginDefinition(
  {
    name,
    dependsOn,
    prepareBuild,
    finishBuild,
  }: {
    name: string;
    dependsOn?: string[];
    prepareBuild?: () => Promise<void>;
    finishBuild?: () => Promise<void>;
  },
): PluginDefinition {
  return {
    meta: {
      name,
      description: `${name} test plugin`,
      dependsOn,
    },
    api: {
      prepareBuild: prepareBuild
        ? async () => {
          await prepareBuild();
          return [];
        }
        : undefined,
      finishBuild: finishBuild
        ? async () => {
          await finishBuild();
          return [];
        }
        : undefined,
    },
    context: {},
    moduleTasks: [],
    tasks: [],
  };
}

test("preparePlugins runs independent prepareBuild hooks in parallel", async () => {
  const prepareEvents: string[] = [];
  const plugins = [
    createPluginDefinition({
      name: "first",
      prepareBuild: async () => {
        prepareEvents.push("first:start");
        await new Promise((resolve) => setTimeout(resolve, 80));
        prepareEvents.push("first:end");
      },
    }),
    createPluginDefinition({
      name: "second",
      prepareBuild: async () => {
        prepareEvents.push("second:start");
        await new Promise((resolve) => setTimeout(resolve, 80));
        prepareEvents.push("second:end");
      },
    }),
  ];

  const startTime = performance.now();
  await preparePlugins(plugins);
  const duration = performance.now() - startTime;

  assert.ok(duration < 140, `expected parallel prepareBuild hooks, received ${duration} ms`);
  assert.deepEqual(
    new Set(prepareEvents),
    new Set(["first:start", "first:end", "second:start", "second:end"]),
  );
});

test("finishPlugins waits for dependency layers before running dependents", async () => {
  const events: string[] = [];
  const plugins = [
    createPluginDefinition({
      name: "meta",
      finishBuild: async () => {
        events.push("meta:start");
        await new Promise((resolve) => setTimeout(resolve, 50));
        events.push("meta:end");
      },
    }),
    createPluginDefinition({
      name: "sitemap",
      dependsOn: ["meta"],
      finishBuild: async () => {
        events.push("sitemap:start");
        assert.ok(events.includes("meta:end"));
        events.push("sitemap:end");
      },
    }),
    createPluginDefinition({
      name: "pagefind",
      finishBuild: async () => {
        events.push("pagefind:start");
        await new Promise((resolve) => setTimeout(resolve, 50));
        events.push("pagefind:end");
      },
    }),
  ];

  const startTime = performance.now();
  await finishPlugins(plugins);
  const duration = performance.now() - startTime;

  assert.ok(duration < 120, `expected dependent finishBuild hooks to overlap by layer, received ${duration} ms`);
  assert.ok(events.indexOf("meta:end") < events.indexOf("sitemap:start"));
});
