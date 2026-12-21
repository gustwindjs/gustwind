import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-scenarios-"));
const results: Array<Record<string, string | number>> = [];

async function measure(name: string, count: number, rebuilt: number, incremental = true, archive = false) {
  const start = performance.now();
  execFileSync(process.execPath, [
    path.join(root, "gustwind-node/cli.ts"),
    "--benchmark", "--output", "./dist",
    incremental ? "--incremental" : "--no-incremental",
    ...(archive ? ["--cache-archive"] : []),
  ], { cwd });
  const wallMs = performance.now() - start;
  const report = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
  assert.equal(report.routesBuilt, rebuilt, name);
  assert.equal(report.cacheHits, count - rebuilt, name);
  const result = {
    name,
    wallMs: Math.round(wallMs),
    buildMs: report.totalDurationMs,
    rebuilt,
    reused: report.cacheHits,
    peakRssMB: Math.round(report.peakMemoryRssBytes / 1e6),
  };
  results.push(result);
  return { report, result };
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

async function remoteRestore(archive: Buffer) {
  const manifest = await readFile(path.join(cwd, "dist/.gustwind/build-cache.json"));
  let published = manifest;
  const first = await readFile(path.join(cwd, "dist/page-0/index.html"));
  const cluster = new Map<string, Buffer>();
  for (let i = 0; i < 12; i++) {
    const name = `/page-${i}/index.html`;
    cluster.set(name, await readFile(path.join(cwd, "dist", name)));
  }
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/.gustwind/build-cache.json") response.end(published);
    else if (request.url === "/.gustwind/build-cache.tar.br") response.end(archive);
    else if (request.url && cluster.has(request.url)) response.end(cluster.get(request.url));
    else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const start = performance.now();
    await promisify(execFile)(process.execPath, [
      path.join(root, "gustwind-node/cli.ts"), "--benchmark", "--output", "./restored",
      "--incremental", "--cache-from", `http://127.0.0.1:${address.port}`,
    ], { cwd });
    const wallMs = Math.round(performance.now() - start);
    const report = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
    assert.deepEqual(requests, ["/.gustwind/build-cache.json", "/.gustwind/build-cache.tar.br"]);
    assert.equal(report.cacheHits, 1000);
    assert.match(await readFile(path.join(cwd, "restored/page-999/index.html"), "utf8"), /Updated/);
    results.push({
      name: "Large HTTP restore", wallMs, buildMs: report.totalDurationMs,
      transferBytes: manifest.length + archive.length,
      rebuilt: report.routesBuilt, reused: report.cacheHits,
      peakRssMB: Math.round(report.peakMemoryRssBytes / 1e6), manifestBytes: manifest.length,
      restoreMs: report.phaseSummary.find(({ name }: { name: string }) => name === "restoreCacheArchive").durationMs,
    });
    requests.length = 0;
    const page = path.join(cwd, "components/Page.html");
    const source = await readFile(page);
    await writeFile(page, "<html><body>Changed</body></html>");
    const sparseStart = performance.now();
    await promisify(execFile)(process.execPath, [
      path.join(root, "gustwind-node/cli.ts"), "--benchmark", "--output", "./sparse",
      "--incremental", "--cache-from", `http://127.0.0.1:${address.port}`,
    ], { cwd });
    const sparse = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
    assert.deepEqual(requests, ["/.gustwind/build-cache.json", "/page-0/index.html"]);
    assert.equal(sparse.cacheHits, 1);
    assert.deepEqual(await readFile(path.join(cwd, "sparse/page-0/index.html")), first);
    results.push({
      name: "Sparse HTTP restore", wallMs: Math.round(performance.now() - sparseStart),
      buildMs: sparse.totalDurationMs, rebuilt: sparse.routesBuilt, reused: sparse.cacheHits,
      peakRssMB: Math.round(sparse.peakMemoryRssBytes / 1e6),
    });
    await writeFile(page, source);
    const partial = JSON.parse(manifest.toString());
    assert.equal(partial.archive.size, archive.length);
    for (const [url, entry] of Object.entries<{ fingerprint: string }>(partial.routes)) {
      if (!cluster.has(`${url}index.html`)) entry.fingerprint = "stale";
    }
    for (const limited of [false, true]) {
      requests.length = 0;
      if (limited) partial.archive.size = 1;
      published = Buffer.from(JSON.stringify(partial));
      const start = performance.now();
      await promisify(execFile)(process.execPath, [
        path.join(root, "gustwind-node/cli.ts"), "--benchmark", "--output", "./cluster",
        "--incremental", "--cache-from", `http://127.0.0.1:${address.port}`,
      ], { cwd });
      const report = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
      assert.equal(report.cacheHits, cluster.size);
      assert.deepEqual(requests.sort(), ["/.gustwind/build-cache.json",
        ...(limited ? ["/.gustwind/build-cache.tar.br"] : cluster.keys())].sort());
      results.push({
        name: limited ? "HTTP byte budget" : "Clustered HTTP hits",
        wallMs: Math.round(performance.now() - start), buildMs: report.totalDurationMs,
        cleanupMs: report.phaseSummary.find(({ name }: { name: string }) =>
          name === "prepareOutputDirectory").durationMs,
        rebuilt: report.routesBuilt, reused: report.cacheHits,
        peakRssMB: Math.round(report.peakMemoryRssBytes / 1e6),
      });
    }
    // A regularly spaced set of stale routes used to account for every
    // sample, making an almost entirely reusable site look like a miss.
    const periodic = JSON.parse(manifest.toString());
    for (let i = 0; i < 8; i++) {
      periodic.routes[`/page-${Math.floor(i * 999 / 7)}/`].fingerprint = "stale";
    }
    published = Buffer.from(JSON.stringify(periodic));
    requests.length = 0;
    const periodicStart = performance.now();
    await promisify(execFile)(process.execPath, [
      path.join(root, "gustwind-node/cli.ts"), "--benchmark", "--output", "./periodic",
      "--incremental", "--cache-from", `http://127.0.0.1:${address.port}`,
    ], { cwd });
    const dense = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
    assert.equal(dense.cacheHits, 992);
    assert.deepEqual(requests, ["/.gustwind/build-cache.json", "/.gustwind/build-cache.tar.br"]);
    results.push({
      name: "Periodic HTTP misses", wallMs: Math.round(performance.now() - periodicStart),
      buildMs: dense.totalDurationMs, rebuilt: dense.routesBuilt, reused: dense.cacheHits,
      peakRssMB: Math.round(dense.peakMemoryRssBytes / 1e6),
    });
    published = manifest;
    requests.length = 0;
    const shared = path.join(cwd, "components/Shared.html");
    const original = await readFile(shared);
    await writeFile(shared, "<footer>Changed on every page</footer>");
    const missStart = performance.now();
    await promisify(execFile)(process.execPath, [
      path.join(root, "gustwind-node/cli.ts"), "--benchmark", "--output", "./miss",
      "--incremental", "--cache-from", `http://127.0.0.1:${address.port}`,
    ], { cwd });
    const miss = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
    assert.deepEqual(requests, ["/.gustwind/build-cache.json"]);
    assert.equal(miss.routesBuilt, 1000);
    assert.ok(!miss.phaseSummary.some(({ name }: { name: string }) => name === "restoreCacheArchive"));
    results.push({
      name: "HTTP route misses", wallMs: Math.round(performance.now() - missStart),
      buildMs: miss.totalDurationMs, rebuilt: miss.routesBuilt, reused: miss.cacheHits,
      peakRssMB: Math.round(miss.peakMemoryRssBytes / 1e6),
    });
    await writeFile(shared, original);
    requests.length = 0;
    await writeFile(path.join(cwd, "yarn.lock"), "# dependency change\n");
    const changedStart = performance.now();
    await promisify(execFile)(process.execPath, [
      path.join(root, "gustwind-node/cli.ts"), "--benchmark", "--output", "./incompatible",
      "--incremental", "--cache-from", `http://127.0.0.1:${address.port}`,
    ], { cwd });
    const changed = JSON.parse(await readFile(path.join(cwd, "benchmark-results.json"), "utf8"));
    assert.deepEqual(requests, ["/.gustwind/build-cache.json"]);
    assert.equal(changed.routesBuilt, 1000);
    results.push({
      name: "Large HTTP mismatch", wallMs: Math.round(performance.now() - changedStart),
      buildMs: changed.totalDurationMs, rebuilt: changed.routesBuilt, reused: changed.cacheHits,
      peakRssMB: Math.round(changed.peakMemoryRssBytes / 1e6),
    });
    await rm(path.join(cwd, "yarn.lock"));
  } finally {
    server.close();
  }
}

async function copiedAssets() {
  const config = path.join(cwd, "plugins.json");
  const assets = path.join(cwd, "assets");
  await mkdir(assets);
  await Promise.all(Array.from({ length: 500 }, (_, i) =>
    writeFile(path.join(assets, `${i}.txt`), `Asset ${i}`)
  ));
  await fixture(1);
  const { plugins } = JSON.parse(await readFile(config, "utf8"));
  plugins[0] = { path: "./router.ts", options: {} };
  plugins.push({ path: path.join(root, "plugins/copy/mod.ts"),
    options: { inputPath: "assets", outputPath: "static" } });
  await writeFile(config, JSON.stringify({ plugins }));
  await measure("Assets 500", 1, 1);
  const kept = path.join(cwd, "dist/static/1.txt");
  const before = (await stat(kept)).mtimeMs;
  await measure("Assets unchanged", 1, 0);
  await rm(path.join(assets, "0.txt"));
  await measure("Assets delete", 1, 1);
  assert.equal((await stat(kept)).mtimeMs, before);
  await assert.rejects(stat(path.join(cwd, "dist/static/0.txt")), { code: "ENOENT" });
}

async function collections() {
  const articles = path.join(cwd, "articles");
  await mkdir(articles);
  const file = (i: number) => path.join(articles, `post-${i}.txt`);
  const output = (i: number) => path.join(cwd, `dist/post-${i}/index.html`);
  const config = JSON.parse(await readFile(path.join(cwd, "plugins.json"), "utf8"));
  config.plugins[0] = {
    path: path.join(root, "routers/config-router/mod.ts"),
    options: {
      routesPath: "articles.json", dataSourcesPath: "articles.ts",
      emitAllRoutes: "compact", reuseBeforeMatch: true,
    },
  };
  await writeFile(path.join(cwd, "plugins.json"), JSON.stringify(config));
  await writeFile(path.join(cwd, "articles.json"), JSON.stringify({
    "/": {
      layout: "Page",
      dataSources: { index: { operation: "count" } },
      expand: {
        layout: "Page", inheritDataSources: false,
        matchBy: { name: "posts", indexer: { operation: "index" }, slug: "slug" },
        dataSources: { index: { operation: "article" } },
      },
    },
    unrelated: { layout: "First" },
  }));
  await writeFile(path.join(cwd, "articles.ts"), `
import { writeFile } from "node:fs/promises";
export function init({ load }) {
  let calls = 0;
  let parsed = 0;
  const files = () => load.dir({ path: "./articles", extension: ".txt", type: "articles" });
  return {
    async count() { return String((await files()).length); },
    async index() {
      if (++calls > 1) throw Error("Repeated collection expansion");
      const entries = await Promise.all((await files()).map(async ({ name, path }) => ({
        slug: name.slice(0, -4), path,
        title: await load.indexFile(path, "article:title:v1", text => {
          parsed++;
          return text.split("\\n", 1)[0];
        })
      })));
      await writeFile("parsed.txt", String(parsed));
      return entries;
    },
    article(post) {
      // Only the first article reads the shared collection.
      return post.slug === "post-0"
        ? this.parentDataSources.posts.map(item => item.title).join(" ")
        : load.textFile(post.path);
    }
  };
}`);
  async function check(name: string, count: number, rebuilt: number, expectedParses: number) {
    const { report, result } = await measure(`Collection ${name}`, count + 2, rebuilt);
    const indexCalls = report.dataSourceResults.filter(
      (call: { operation: string }) => call.operation === "index",
    ).length;
    assert.equal(indexCalls, 1);
    const routeBytes = (await stat(path.join(cwd, "dist/routes.json"))).size;
    const parsed = Number(await readFile(path.join(cwd, "parsed.txt"), "utf8"));
    assert.equal(parsed, expectedParses, name);
    Object.assign(result, { indexCalls, routeBytes, parsed });
    return routeBytes;
  }
  await rm(path.join(cwd, "dist"), { recursive: true, force: true });
  const sizes: number[] = [];
  for (let start = 0; start < 400; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, i) =>
      writeFile(file(start + i), `Article ${start + i}\n${"a".repeat(256)}`)
    ));
    if (start === 0 || start === 300) {
      const count = start + 100;
      sizes.push(await check(String(count), count, start === 0 ? 102 : 302, start === 0 ? 100 : 300));
    }
  }
  assert.ok(sizes[1] < sizes[0] * 5, "route manifest grew faster than the collection");
  await check("warm", 400, 0, 0);
  await writeFile(file(42), "Article 42\nOnly the body changed");
  await check("body", 400, 1, 1);
  assert.match(await readFile(output(42), "utf8"), /Only the body changed/);
  await writeFile(file(42), "edited body");
  await check("edit", 400, 2, 1);
  for (const i of [0, 42]) assert.match(await readFile(output(i), "utf8"), /edited body/);
  await writeFile(file(400), "added body");
  await check("add", 401, 3, 1);
  assert.match(await readFile(output(0), "utf8"), /added body/);
  await rm(file(400));
  await check("delete", 400, 2, 0);
  await assert.rejects(stat(output(400)), { code: "ENOENT" });
  assert.doesNotMatch(await readFile(output(0), "utf8"), /added body/);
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
  await rm(path.join(cwd, "dist"), { recursive: true });
  await fixture(1000);
  await measure("Large fresh", 1000, 1000);
  await measure("Large unchanged", 1000, 0);
  await writeFile(path.join(cwd, "dist/page-99/index.html"), "");
  await measure("Large repair", 1000, 1);
  assert.match(await readFile(path.join(cwd, "dist/page-99/index.html"), "utf8"), /Updated/);
  const archive = path.join(cwd, "dist/.gustwind/build-cache.tar.br");
  await assert.rejects(stat(archive), { code: "ENOENT" });
  await measure("Large publish", 1000, 0, true, true);
  assert.ok((await stat(archive)).size > 0);
  const original = await readFile(archive);
  await rm(archive);
  await measure("Large republish", 1000, 0, true, true);
  assert.deepEqual(await readFile(archive), original);
  await remoteRestore(original);
  await collections();
  await copiedAssets();
  console.table(results);
  await mkdir(path.join(root, "reports"), { recursive: true });
  await writeFile(path.join(root, "reports/benchmark-scenarios.json"), JSON.stringify(results, null, 2) + "\n");
} finally {
  await rm(cwd, { recursive: true, force: true });
}
