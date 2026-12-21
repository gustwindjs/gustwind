import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-scenarios-"));
const results: Array<Record<string, string | number>> = [];

async function measure(name: string, count: number, rebuilt: number, incremental = true) {
  const start = performance.now();
  execFileSync(process.execPath, [
    path.join(root, "gustwind-node/cli.ts"),
    "--benchmark", "--output", "./dist",
    incremental ? "--incremental" : "--no-incremental",
  ], { cwd });
  const wallMs = performance.now() - start;
  const report = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
  assert.equal(report.routesBuilt, rebuilt, name);
  assert.equal(report.cacheHits, count - rebuilt, name);
  results.push({
    name,
    wallMs: Math.round(wallMs),
    buildMs: report.totalDurationMs,
    rebuilt,
    reused: report.cacheHits,
    peakRssMB: Math.round(report.peakMemoryRssBytes / 1e6),
  });
}

async function fixture(count: number) {
  await writeFile(path.join(cwd, "router.ts"), `
export const plugin = {
  meta: { name: "benchmark-router", description: "Generated routes" },
  init() {
    const routes = Object.fromEntries(Array.from({ length: ${count} }, (_, i) =>
      ["page-" + i, { layout: i ? "Page" : "First", context: { index: i } }]
    ));
    return {
      getAllRoutes() { return { routes, tasks: [] }; },
      matchRoute(url) { return routes[url.slice(1, -1)]; }
    };
  }
};`);
}

try {
  await mkdir(path.join(cwd, "components"));
  const component = (name: string, html: string) =>
    writeFile(path.join(cwd, "components", `${name}.html`), html);
  await writeFile(path.join(cwd, "utilities.ts"), "export function init() { return {}; }");
  await writeFile(path.join(cwd, "plugins.json"), JSON.stringify({
    env: {},
    plugins: [
      { path: "./router.ts", options: {} },
      { path: path.join(root, "plugins/meta/mod.ts"), options: { meta: {} } },
      {
        path: path.join(root, "renderers/htmlisp-renderer/mod.ts"),
        options: {
          components: [{ path: "./components" }],
          globalUtilitiesPath: "./utilities.ts",
        },
      },
    ],
  }));
  await component("Shared", "<footer>Original</footer>");
  await component("Page", `<html><body><main &children="(get context index)"></main><Shared/></body></html>`);
  await component("First", "<html><body>First<Shared/></body></html>");
  await fixture(50);
  await measure("Fresh incremental", 50, 50);
  await measure("Unchanged", 50, 0);
  await component("First", "<html><body>Edited<Shared/></body></html>");
  await measure("Single page", 50, 1);
  assert.match(await readFile(path.join(cwd, "dist/page-0/index.html"), "utf8"), /Edited/);
  await component("Shared", "<footer>Updated</footer>");
  await measure("Shared component", 50, 50);
  assert.match(await readFile(path.join(cwd, "dist/page-49/index.html"), "utf8"), /Updated/);
  await measure("Full rebuild", 50, 50, false);
  await fixture(1000);
  await measure("Large fresh", 1000, 1000);
  await measure("Large unchanged", 1000, 0);
  console.table(results);
  await mkdir(path.join(root, "reports"), { recursive: true });
  await writeFile(path.join(root, "reports/benchmark-scenarios.json"), JSON.stringify(results, null, 2) + "\n");
} finally {
  await rm(cwd, { recursive: true, force: true });
}
