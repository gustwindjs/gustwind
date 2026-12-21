import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

test("manual restart picks up a dependency change outside the watched tree", { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "gustwind-unwatched-"));
  const cwd = path.join(root, "project");
  await mkdir(cwd);
  t.after(() => rm(root, { force: true, recursive: true }));
  const external = path.join(root, "external.ts");
  await writeFile(external, 'export const text = "before";');
  await writeFile(path.join(cwd, "plugins.json"), JSON.stringify({
    plugins: [{ path: "./plugin.ts", options: {} }],
  }));
  await writeFile(path.join(cwd, "plugin.ts"), `
    import { text } from "../external.ts";
    export const plugin = {
      meta: { name: "session", description: "test" },
      init() {
        const page = { layout: "Page" };
        return {
          getAllRoutes: () => ({ routes: { "/": page }, tasks: [] }),
          matchRoute: () => page,
          renderLayout: () => text,
        };
      },
    };`);
  const child = spawn(process.execPath, [path.resolve("scripts/watch-build.ts"), "--session"], {
    cwd, stdio: ["pipe", "pipe", "inherit"], signal: t.signal,
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function request(command: string) {
    child.stdin.write(`${command}\n`);
    for (;;) {
      const { done, value } = await lines.next();
      assert.equal(done, false);
      if (!value.startsWith("[watch]")) continue;
      assert.match(value, /built/);
      return readFile(path.join(cwd, "build/index.html"), "utf8");
    }
  }
  try {
    assert.equal(await request("build"), "before");
    await writeFile(external, 'export const text = "after";');
    assert.equal(await request("restart"), "after");
  } finally {
    child.stdin.end();
    assert.equal((await exited)[0], 0);
  }
});

test("manual build sessions queue requests, reload on demand and drain on EOF", { timeout: 20000 }, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-session-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await writeFile(path.join(cwd, "plugins.json"), JSON.stringify({
    plugins: [{ path: "./plugin.ts", options: {} }],
  }));
  await writeFile(path.join(cwd, "plugin.ts"), `
    export const plugin = {
      meta: { name: "session", description: "test" },
      init() {
        const page = { layout: "Page" };
        return {
          getAllRoutes: () => ({ routes: { "/": page }, tasks: [] }),
          matchRoute: () => page,
          renderLayout: () => "ready",
        };
      },
    };`);
  const child = spawn(process.execPath, [path.resolve("scripts/watch-build.ts"), "--session"], {
    cwd, stdio: ["pipe", "pipe", "inherit"], signal: t.signal,
  });
  const exited = once(child, "exit");
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stdin.end("build\n\nrestart\nbuild\n");
  assert.equal((await exited)[0], 0);
  const pids = [...log.matchAll(/\[watch\] built .*pid (\d+)/g)].map((match) => match[1]);
  assert.equal(pids.length, 4, log);
  assert.equal(pids[0], pids[1]);
  assert.notEqual(pids[1], pids[2]);
  assert.equal(pids[2], pids[3]);
  assert.equal(await readFile(path.join(cwd, "build/index.html"), "utf8"), "ready");
});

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
