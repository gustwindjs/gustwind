import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-cache-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const file = (name: string) => path.join(cwd, name);
  const put = (name: string, value: string) => writeFile(file(name), value);
  const read = (name: string) => readFile(file(name), "utf8");
  await put("label.ts", 'export const label = "one";');
  await put("page.ts", `
    import { label } from "./label.ts";
    export const plugin = {
      meta: { name: "page", description: "fixture" },
      init({ options }) {
        const page = { layout: "Page" };
        return {
          getAllRoutes: () => ({ routes: { "/": page }, tasks: [] }),
          matchRoute: () => page,
          renderLayout: () => label + (options.suffix ?? ""),
        };
      },
    };`);
  const configure = (suffix = "", copy = false) => put("plugins.json", JSON.stringify({
    plugins: [
      { path: "./page.ts", options: { suffix } },
      ...(copy ? [{ path: path.resolve("plugins/copy/mod.ts"),
        options: { inputPath: "assets", outputPath: "static" } }] : []),
    ],
  }));
  await configure();
  async function run(hits: number, bundle = false) {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [path.resolve("gustwind-node/cli.ts"), "--build", "--output", "dist",
        ...(bundle ? ["--bundle-plugins"] : [])], { cwd });
    assert.doesNotMatch(stderr, /Plugin bundling failed/);
    assert.match(stdout, new RegExp(`reused ${hits} routes`));
  }
  return { file, put, read, run, configure };
}

test("installed module metadata and project lockfiles invalidate cached pages", async (t) => {
  const { file, put, read, run } = await fixture(t);
  await mkdir(file("node_modules/example"), { recursive: true });
  const install = async (version: string) => {
    await put("node_modules/example/package.json", JSON.stringify({
      name: "example", version, type: "module", exports: "./index.js",
    }));
    await put("node_modules/example/index.js", `export const label = "${version}";`);
  };
  await put("label.ts", 'export { label } from "example";');
  await install("1.0.0");
  await run(0);
  await run(1);
  await install("2.0.0");
  await run(0);
  assert.equal(await read("dist/index.html"), "2.0.0");
  await put("pnpm-lock.yaml", "lockfileVersion: 9");
  await run(0);
  await run(1);
  await rm(file("pnpm-lock.yaml"));
  await run(0);
});

test("plugin bundles refresh after source, configuration, dependency and artifact changes", async (t) => {
  const { file, put, read, run, configure } = await fixture(t);
  await run(0, true);
  const dir = file(".gustwind/plugins");
  const entry = path.join(dir, (await readdir(dir)).find((name) => name.startsWith("plugin-"))!);
  const before = await stat(entry);
  await run(1, true);
  assert.equal((await stat(entry)).mtimeMs, before.mtimeMs);
  await rm(entry);
  await run(1, true);
  await stat(entry);
  await put("label.ts", 'export const label = "two";');
  await run(0, true);
  await configure("!");
  await run(0, true);
  assert.equal(await read("dist/index.html"), "two!");
  await put("package-lock.json", "{}");
  await run(0, true);
  await run(1, true);
  await run(0);
  assert.equal(await read("dist/index.html"), "two!");
});

test("copy tasks repair changed files and remove only owned outputs", async (t) => {
  const { file, put, read, run, configure } = await fixture(t);
  await configure("", true);
  await mkdir(file("assets/nested"), { recursive: true });
  await put("assets/nested/kept", "keep");
  await put("assets/example", "one");
  await run(0);
  const kept = file("dist/static/nested/kept");
  const before = (await stat(kept)).mtimeMs;
  await put("assets/example", "two");
  await run(1);
  assert.equal(await read("dist/static/example"), "two");
  await put("dist/static/example", "bad");
  await run(1);
  assert.equal(await read("dist/static/example"), "two");
  await rm(file("assets/example"));
  await put("dist/static/unrelated", "mine");
  await run(0);
  await assert.rejects(stat(file("dist/static/example")), { code: "ENOENT" });
  assert.equal((await stat(kept)).mtimeMs, before);
  await configure();
  await run(0);
  await assert.rejects(stat(kept), { code: "ENOENT" });
  assert.equal(await read("dist/static/unrelated"), "mine");
});
