import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { initLoadApi } from "../../load-adapters/node.ts";
import { plugin } from "./mod.ts";
import { createSend } from "../../gustwind-utilities/plugins.ts";

test("OG PNGs persist across plugin instances and follow the rendered SVG", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-og-"));
  const cache = path.join(cwd, ".gustwind/persistent-assets/og");
  async function render(color: string) {
    const hooks = await plugin.init({
      cwd,
      outputDirectory: cwd,
      mode: "production",
      renderComponent: () => assert.fail(),
      renderComponentSync: () => assert.fail(),
      options: { layout: "og.html" },
      load: {
        ...initLoadApi([]),
        textFile: async () =>
          `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" &fill="(get context color)"/></svg>`,
      },
    });
    assert.ok(hooks.beforeEachRender);
    const tasks = await hooks.beforeEachRender({
      url: "/",
      context: { color },
      send: createSend(["gustwind-meta-plugin", "htmlisp-renderer-plugin"].map((name) => ({
        meta: { name, description: name }, context: {}, tasks: [],
        api: { onMessage: () => ({ result: {} }) },
      }))),
      matchRoute: async () => undefined,
      route: { layout: "Page" },
      pluginContext: {},
    });
    assert.ok(tasks);
    const task = tasks[0];
    assert.equal(task.type, "writeFile");
    return task.payload.data;
  }
  try {
    const first = await render("red");
    const [key] = await readdir(cache);
    const png = path.join(cache, key, "og.png");
    await utimes(png, 1, 1);
    assert.deepEqual(await render("red"), first);
    assert.equal((await stat(png)).mtimeMs, 1000);
    assert.notDeepEqual(await render("blue"), first);
    assert.equal((await readdir(cache)).length, 2);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});
