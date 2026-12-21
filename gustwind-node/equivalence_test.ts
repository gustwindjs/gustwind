import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(import.meta.dirname, "cli.ts");
const cacheFiles = new Set([".gustwind/build-cache.json", ".gustwind/build-cache.tar.br"]);

async function published(root: string) {
  const files = new Map<string, Buffer>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const key = file.slice(root.length + 1).replaceAll("\\", "/");
    if (cacheFiles.has(key)) continue;
    const bytes = await readFile(file);
    files.set(key, key.endsWith(".html")
      ? Buffer.from(bytes.toString().replace(/<meta property="built" content="[^"]*"\s*\/?>/g, ""))
      : bytes);
  }
  return files;
}

async function build(cwd: string, incremental: boolean) {
  await exec(process.execPath, [
    cli, "--benchmark", "--output", "dist", incremental ? "--incremental" : "--no-incremental",
  ], { cwd });
  return JSON.parse(await readFile(join(cwd, "benchmark-results.json"), "utf8"));
}

test("seeded edits preserve the complete published tree across incremental and clean builds", async (t) => {
  const seed = Number(process.env.GUSTWIND_TEST_SEED ?? 182);
  assert.ok(Number.isSafeInteger(seed), "GUSTWIND_TEST_SEED must be an integer");
  let state = seed >>> 0;
  const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  const root = await mkdtemp(join(tmpdir(), "gustwind-equivalence-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cwd = join(root, "incremental");
  const clean = join(root, "clean");
  const history: string[] = [];
  const write = (file: string, value: string) => writeFile(join(cwd, file), value);
  for (const dir of ["components", "scripts", "assets"]) await mkdir(join(cwd, dir), { recursive: true });
  const plugin = (location: string, options: object) => ({
    path: resolve(import.meta.dirname, "..", location, "mod.ts"), options, parallelInit: true,
  });
  let site = "https://example.org";
  const configure = () => write("plugins.json", JSON.stringify({ env: {}, plugins: [
    plugin("routers/config-router", {
      routesPath: "routes.json", dataSourcesPath: "sources.ts", reuseBeforeMatch: true, emitAllRoutes: "compact",
    }),
    plugin("plugins/meta", { meta: { url: site } }),
    plugin("renderers/htmlisp-renderer", { components: [{ path: "components" }], globalUtilitiesPath: "utilities.ts" }),
    plugin("plugins/copy", { inputPath: "assets", outputPath: "assets" }),
    plugin("plugins/og", { layout: "og.html" }),
    plugin("plugins/script", { scriptsPath: ["scripts"], cacheModules: true }),
    plugin("plugins/sitemap", { routesOnly: true }),
    plugin("plugins/pagefind", { writeUiAssets: false }),
  ] }));
  const pages = new Map([["/", "Home"], ["guide", "Guide"], ["about", "About"]]);
  const savePages = () => write("routes.json", JSON.stringify(Object.fromEntries(
    [...pages].map(([key, title]) => [key, {
      layout: "Page", context: { title }, scripts: [{ name: "app" }],
      dataSources: { suffix: { operation: "suffix" } },
    }]),
  )));
  const layout = (tag: string) => write("components/Page.html",
    `<html lang="en"><head><title &children="title"></title></head><body><${tag} &children="title"></${tag}><p &children="suffix"></p></body></html>`);
  const og = (color: string) => write("og.html",
    `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="${color}"/></svg>`);
  await Promise.all([
    configure(), savePages(), layout("h1"), og("red"),
    write("sources.ts", 'import { suffix } from "./dependency.ts"; export function init() { return { suffix: () => suffix }; }'),
    write("dependency.ts", 'export const suffix = "original";'),
    write("utilities.ts", "export function init() { return {}; }"),
    write("scripts/app.ts", 'import "../style.css"; console.log("initial");'),
    write("style.css", "body { color: red; }"),
    write("assets/old.txt", "asset"),
  ]);
  let previous = new Map<string, Buffer>();
  async function check(edit: string) {
    history.push(edit);
    try {
      await rm(clean, { recursive: true, force: true });
      await cp(cwd, clean, { recursive: true, filter: (file) =>
        !["dist", ".gustwind", "benchmark-results.json"].some((key) => file === join(cwd, key))
      });
      const [report] = await Promise.all([build(cwd, true), build(clean, false)]);
      if (edit === "warm") assert.equal(report.cacheHits, pages.size);
      const [actual, expected] = await Promise.all([cwd, clean].map((dir) => published(join(dir, "dist"))));
      for (const key of [...new Set([...actual.keys(), ...expected.keys()])].sort()) {
        const a = actual.get(key);
        const b = expected.get(key);
        assert.ok(a && b, `${key}: ${a ? "unexpected" : "missing"} incremental file`);
        if (!a.equals(b)) {
          const offset = a.findIndex((byte, i) => byte !== b[i]);
          assert.fail(`${key}: different bytes at ${offset < 0 ? a.length : offset} (${a.length} vs ${b.length})`);
        }
      }
      for (const pattern of [/^pagefind\/fragment\//, /^(?!pagefind\/).*\.css$/, /^(?!pagefind\/).*\.js$/, /og\.png$/, /^sitemap\.xml$/]) {
        assert.ok([...actual.keys()].some((key) => pattern.test(key)), `Missing output ${pattern}`);
      }
      const changed = [...expected].some(([key, bytes]) => !previous.get(key)?.equals(bytes)) ||
        previous.size !== expected.size;
      assert.equal(changed, edit !== "warm", `Unexpected output change status for ${edit}`);
      previous = expected;
    } catch (cause) {
      throw new Error(`Seed ${seed}: ${history.join(" → ")}: ${String(cause)}`, { cause });
    }
  }
  await check("initial");
  await check("warm");
  const edits: [string, () => Promise<void>][] = [
    ["add route", async () => { pages.set(`extra-${next()}`, "Extra"); await savePages(); }],
    ["edit route", async () => { pages.set("/", `Home ${next()}`); await savePages(); }],
    ["rename route", async () => { pages.delete("guide"); pages.set("manual", "Guide"); await savePages(); }],
    ["delete route", async () => { pages.delete("about"); await savePages(); }],
    ["rename asset", () => rename(join(cwd, "assets/old.txt"), join(cwd, "assets/new.txt"))],
    ["configuration", async () => { site = `https://site-${next()}.example.org`; await configure(); }],
    ["dependency", () => write("dependency.ts", `export const suffix = "changed ${next()}";`)],
    ["component", () => layout("h2")],
    ["script", () => write("scripts/app.ts", `import "../style.css"; console.log(${next()});`)],
    ["CSS", () => write("style.css", "body { color: blue; }")],
    ["image", () => og("blue")],
  ];
  while (edits.length) {
    const [[name, apply]] = edits.splice(next() % edits.length, 1);
    await apply();
    await check(name);
  }
});
