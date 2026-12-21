import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  createSend,
  finishPlugins,
  importPlugins,
  preparePlugins,
} from "./plugins.ts";
import type { PluginDefinition } from "./pluginsCore.ts";
import type { Plugin, PluginOptions } from "../types.ts";
import { initRender } from "../render-runtime/mod.ts";
import { initNodeRender } from "../gustwind-node/mod.ts";
import { initLoadApi } from "../load-adapters/node.ts";

function configured(modules: Plugin[], parallelInit = false) {
  return importPlugins({
    cwd: process.cwd(), mode: "production", outputDirectory: "", initLoadApi,
    pluginDefinitions: modules.map((module) => ({ module, options: {}, parallelInit })),
  });
}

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
