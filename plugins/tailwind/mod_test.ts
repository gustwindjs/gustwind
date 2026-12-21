import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";

test("Tailwind cache misses and switching CLI bundles preserve page fingerprints", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-css-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const source = path.resolve("gustwind-node/cli.ts");
  const bundled = path.join(cwd, "cli.mjs");
  await symlink(path.resolve("node_modules"), path.join(cwd, "node_modules"), "junction");
  await build({ entryPoints: [source], outfile: bundled, format: "esm", platform: "node",
    packages: "external", bundle: true, target: "node24" });
  await mkdir(path.join(cwd, "site"));
  for (const file of ["site/tailwind.css", "site/tailwindSetup.ts"]) {
    await copyFile(file, path.join(cwd, file));
  }
  const template = path.join(cwd, "site/template.ts");
  await writeFile(template, 'export const classes = "overflow-auto";');
  await writeFile(path.join(cwd, "plugins.json"), JSON.stringify({ plugins: [
    { path: "./page.ts", options: {} },
    { path: path.resolve("plugins/tailwind/mod.ts"), options: {
      cssPath: "./site/tailwind.css", setupPath: "./site/tailwindSetup.ts", cacheContent: true,
    } },
  ] }));
  await writeFile(path.join(cwd, "page.ts"), `
    export const plugin = {
      meta: { name: "page", description: "fixture" },
      init() {
        const page = { layout: "Page" };
        return {
          getAllRoutes: () => ({ routes: { "/": page }, tasks: [] }),
          matchRoute: () => page,
          renderLayout: () => '<html><head></head><body class="p-72"></body></html>',
        };
      },
    };`);
  async function run(cli: string, hits: number) {
    const { stdout } = await promisify(execFile)(process.execPath,
      [cli, "--build", "--output", "dist"], { cwd });
    assert.match(stdout, new RegExp(`reused ${hits} routes`));
  }
  await run(source, 0);
  await run(source, 1);
  await run(bundled, 1);
  await rm(path.join(cwd, ".gustwind/persistent-assets/tailwind"), { recursive: true });
  await run(source, 1);
  const styles = (await readdir(path.join(cwd, "dist"))).filter((file) => file.endsWith(".css"));
  assert.equal(styles.length, 1);
  const css = await readFile(path.join(cwd, "dist", styles[0]), "utf8");
  assert.match(css, /\.overflow-auto/);
  assert.doesNotMatch(css, /\.p-72\b/);
  await writeFile(template, 'export const classes = "overflow-auto p-72";');
  await run(bundled, 0);
  await run(source, 1);
});
