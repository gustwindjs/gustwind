import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

test("watch build reuses content workers and refreshes transitive modules", { timeout: 20000 }, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-watch-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const put = (file: string, value: string) => writeFile(path.join(cwd, file), value);
  await put("plugins.json", JSON.stringify({ plugins: [{ path: "./plugin.ts", options: {} }] }));
  await put("data.md", "first");
  await put("prefix.ts", 'export const prefix = "A";');
  await put("plugin.ts", `
    import { prefix } from "./prefix.ts";
    export const plugin = {
      meta: { name: "test", description: "watch fixture" },
      init({ load, options }) {
        const page = { layout: "Page" };
        return {
          getAllRoutes: () => ({ routes: { "/": page }, tasks: [] }),
          matchRoute: () => page,
          renderLayout: async () => prefix + await load.textFile("data.md") + (options.suffix ?? ""),
        };
      },
    };`);
  const child = spawn(process.execPath, [path.resolve("scripts/watch-build.ts")], {
    cwd, stdio: ["ignore", "pipe", "inherit"], signal: t.signal,
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function built(output: string) {
    for (;;) {
      const { done, value } = await lines.next();
      assert.equal(done, false);
      if (!value.startsWith("[watch]")) continue;
      assert.match(value, /built/);
      assert.equal(await readFile(path.join(cwd, "build/index.html"), "utf8"), output);
      return value.match(/pid (\d+)/)?.[1];
    }
  }
  try {
    const pid = await built("Afirst");
    await put("data.md", "second");
    assert.equal(await built("Asecond"), pid);
    await put("prefix.ts", 'export const prefix = "B";');
    assert.notEqual(await built("Bsecond"), pid);
    await put("plugins.json", JSON.stringify({ plugins: [{ path: "./plugin.ts", options: { suffix: "!" } }] }));
    await built("Bsecond!");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }
  }
});
