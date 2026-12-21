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
  async function run(hits: number, bundle = false, output = "dist") {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [path.resolve("gustwind-node/cli.ts"), "--build", "--output", output,
        ...(bundle ? ["--bundle-plugins"] : [])], { cwd });
    assert.doesNotMatch(stderr, /Plugin bundling failed/);
    assert.match(stdout, new RegExp(`reused ${hits} routes`));
  }
  return { file, put, read, run, configure };
}

test("erased type imports do not invalidate pages but runtime imports still do", async (t) => {
  const { put, run } = await fixture(t);
  await put("types.ts", "export type Name = string;");
  await put("label.ts", 'import type { Name } from "./types.ts"; export const label: Name = "one";');
  await run(0);
  await put("types.ts", "export type Name = string | number;");
  await run(1);
  await put("label.ts", 'import type { Name } from "./types.ts"; export { name as label } from "./types.ts";');
  await put("types.ts", 'export type Name = string; export const name = "hello";');
  await run(0);
  await put("types.ts", 'export type Name = string; export const name = "world";');
  await run(0);
});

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
  await writeFile(file("bun.lockb"), Buffer.from([255]));
  await run(0);
  await run(1);
  await writeFile(file("bun.lockb"), Buffer.from([254]));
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
  await assert.rejects(stat(entry), { code: "ENOENT" });
  await configure("!");
  await run(0, true);
  assert.equal(await read("dist/index.html"), "two!");
  await put("package-lock.json", "{}");
  await run(0, true);
  await run(1, true);
  await run(0);
  assert.equal(await read("dist/index.html"), "two!");
});

test("bundle collection preserves other outputs and unrelated files", async (t) => {
  const { file, put, run } = await fixture(t);
  const dir = file(".gustwind/plugins");
  await Promise.all([run(0, true), run(0, true, "second")]);
  const entries = async () => (await readdir(dir)).filter((name) => name.startsWith("plugin-"));
  const original = await entries();
  assert.equal(original.length, 1);
  await put(".gustwind/plugins/unmanaged.mjs", "// mine");
  await put("label.ts", 'export const label = "two";');
  await run(0, true);
  assert.equal((await entries()).length, 2);
  await stat(path.join(dir, original[0]));
  await run(0, true, "second");
  assert.equal((await entries()).length, 1);
  await assert.rejects(stat(path.join(dir, original[0])), { code: "ENOENT" });
  await stat(path.join(dir, "unmanaged.mjs"));
  await run(1, true);
  await run(0, false, "second");
  assert.equal((await entries()).length, 1);
  await run(0, false);
  assert.equal((await entries()).length, 0);
});

test("Pagefind sees copied HTML additions, edits and removals in the same build", async (t) => {
  const { file, put, read, run, configure } = await fixture(t);
  await configure("", true);
  const config = JSON.parse(await read("plugins.json"));
  config.plugins.unshift({ path: path.resolve("plugins/pagefind/mod.ts"), options: { writeUiAssets: false } });
  await put("plugins.json", JSON.stringify(config));
  await put("label.ts", `export const label = '<html lang="en"><body>Home</body></html>';`);
  await mkdir(file("assets"));
  const fragments = async () => (await readdir(file("dist/pagefind/fragment"))).sort();
  await put("assets/extra.html", '<html lang="en"><body>Additional</body></html>');
  await run(0);
  const first = await fragments();
  assert.equal(first.length, 2);
  await put("assets/extra.html", '<html lang="en"><body>Replacement</body></html>');
  await run(1);
  const second = await fragments();
  assert.equal(second.length, 2);
  assert.notDeepEqual(second, first);
  await rm(file("assets/extra.html"));
  await run(0);
  assert.equal((await fragments()).length, 1);
  await run(1);
  await put("dist/pagefind/unrelated", "mine");
  await configure("", true);
  await run(0);
  assert.deepEqual(await fragments(), []);
  assert.equal(await read("dist/pagefind/unrelated"), "mine");
});

test("generated tasks skip unchanged writes, repair damage and release only intact files", async (t) => {
  const { file, put, read, run, configure } = await fixture(t);
  await put("assets.ts", `
    export const plugin = {
      meta: { name: "assets", description: "fixture" },
      init({ outputDirectory }) {
        return { finishBuild: () => ["a", "b", "c"].map(file => ({
          type: "writeTextFile", payload: { outputDirectory, file, data: "original" },
        })) };
      },
    };`);
  const config = JSON.parse(await read("plugins.json"));
  config.plugins.push({ path: "./assets.ts", options: {} });
  await put("plugins.json", JSON.stringify(config));
  await run(0, true);
  const modified = async () => (await stat(file("dist/a"), { bigint: true })).mtimeNs;
  const before = await modified();
  await put("dist/b", "tampered");
  await rm(file("dist/c"));
  await run(1, true);
  assert.equal(await modified(), before);
  assert.equal(await read("dist/b"), "original");
  assert.equal(await read("dist/c"), "original");
  await put("dist/c", "user edit");
  await configure();
  await run(0);
  await assert.rejects(stat(file("dist/a")), { code: "ENOENT" });
  await assert.rejects(stat(file("dist/b")), { code: "ENOENT" });
  assert.equal(await read("dist/c"), "user edit");
});

test("one copy plugin can publish multiple targets and retire just one", async (t) => {
  const { file, put, read, run, configure } = await fixture(t);
  await configure("", true);
  await mkdir(file("assets"));
  await put("assets/example", "shared");
  const config = JSON.parse(await read("plugins.json"));
  config.plugins[1].options = { targets: [
    config.plugins[1].options, { inputPath: "assets", outputPath: "second" },
  ] };
  await put("plugins.json", JSON.stringify(config));
  await run(0);
  await run(1);
  assert.equal(await read("dist/second/example"), "shared");
  await configure("", true);
  await run(0);
  assert.equal(await read("dist/static/example"), "shared");
  await assert.rejects(stat(file("dist/second/example")), { code: "ENOENT" });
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
