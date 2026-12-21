import * as path from "node:path";
import { createHash } from "node:crypto";
import { brotliCompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { buildNode } from "./build.ts";
import { createIndexCache } from "./indexCache.ts";
import { runWithTaskLog } from "../utilities/taskLogContext.ts";
import { CACHE_MANIFEST_PATH, hashDependencyTasks, withDependencyCache } from "../utilities/incrementalBuildCache.ts";
import { acquireBuildLock } from "./buildOutput.ts";

test("cache recovery preserves the last validated manifest and edited retired routes", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-recovery-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const outputDirectory = path.join(cwd, "dist");
  const manifest = path.join(outputDirectory, CACHE_MANIFEST_PATH);
  const index = path.join(outputDirectory, "index.html");
  await writeFile(path.join(cwd, "site.ts"), `
    export const plugin = {
      meta: { name: "fixture", description: "Recovery" },
      init({ options }) {
        const page = { layout: "Page" };
        const routes = options.retire ? { "/": page } : { "/": page, docs: page, old: page };
        return {
          getAllRoutes: () => ({ routes, tasks: [] }),
          matchRoute: () => page,
          renderLayout: () => options.html,
        };
      },
    };`);
  const valid = "<html><body>ready</body></html>";
  const build = (html = valid, retire = false, clean = false) => buildNode({
    cwd, outputDirectory, validateOutput: true, cacheArchive: true, clean,
    pluginDefinitions: [{ path: "./site.ts", options: { html, retire } }],
  });
  await build();
  const previous = await readFile(manifest);
  const release = await acquireBuildLock(outputDirectory);
  try {
    await assert.rejects(build(), /Another Gustwind build/);
    assert.deepEqual(await readFile(manifest), previous);
  } finally {
    await release();
  }
  await assert.rejects(build("<html><body><a /></body></html>"), /non-void/);
  assert.deepEqual(await readFile(manifest), previous);
  await build();
  assert.equal(await readFile(index, "utf8"), valid);
  assert.equal((await build()).cacheHits, 3);

  for (const damage of ["truncated", "missing"]) {
    if (damage === "missing") await rm(manifest);
    else await writeFile(manifest, '{"routes":');
    await writeFile(index, "partial");
    await assert.rejects(build(), /Refusing to clear.*--clean/);
    assert.equal(await readFile(index, "utf8"), "partial");
    assert.equal((await build(valid, false, true)).routesBuilt, 3);
    assert.equal((await build()).cacheHits, 3);
    assert.equal(await readFile(index, "utf8"), valid);
  }

  const edited = path.join(outputDirectory, "docs/index.html");
  const manual = valid.replace("ready", "other");
  await writeFile(edited, manual);
  await writeFile(`${manifest}.tmp`, '{"routes":');
  await build(valid, true);
  assert.equal(await readFile(edited, "utf8"), manual);
  await assert.rejects(stat(path.join(outputDirectory, "old/index.html")), { code: "ENOENT" });
  await assert.rejects(stat(`${manifest}.tmp`), { code: "ENOENT" });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(manifest, "utf8")).routes), ["/"]);
});

test("plugin settings and order invalidate pages, object key order does not", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-options-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await writeFile(path.join(cwd, "page.ts"), `
    export const plugin = {
      meta: { name: "page", description: "fixture" },
      init({ options }) {
        const page = { layout: "Page" };
        return {
          getAllRoutes: () => ({ routes: { "/": page }, tasks: [] }),
          matchRoute: () => page,
          renderLayout: () => options.display.label,
        };
      },
    };`);
  await writeFile(path.join(cwd, "extra.ts"), `
    export const plugin = { meta: { name: "extra", description: "fixture" }, init: () => ({}) };`);
  const build = (display: Record<string, unknown>, reverse = false) => {
    const plugins = [
      { path: "./page.ts", options: { display }, module: undefined as never },
      { path: "./extra.ts", options: {}, module: undefined as never },
    ];
    return buildNode({ cwd, outputDirectory: "out", pluginDefinitions: reverse ? plugins.reverse() : plugins });
  };
  await build({ label: "first", list: [1, 2] });
  assert.equal((await build({ list: [1, 2], label: "first" })).cacheHits, 1);
  const options = { label: "second", list: [1, 2] };
  assert.equal((await build(options)).routesBuilt, 1);
  assert.equal(await readFile(path.join(cwd, "out/index.html"), "utf8"), "second");
  assert.equal((await build(options, true)).routesBuilt, 1);
  assert.equal((await build(options, true)).cacheHits, 1);
  assert.equal((await build({ ...options, list: [2, 1] }, true)).routesBuilt, 1);
  assert.equal((await build({ ...options, dynamic: () => true })).cacheHits, 0);
});

test("only validated index entries supply raw file digests within one build", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-digest-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const output = path.join(cwd, "out");
  const file = path.join(cwd, "article.md");
  const hash = () => hashDependencyTasks(cwd, [
    { type: "readTextFile", payload: { path: file, type: "" } },
  ]);
  await writeFile(file, Buffer.from([255, 0, 42]));
  const expected = await hash();
  const cold = createIndexCache(cwd, output);
  await cold.forTasks([])(file, "v1", () => "metadata");
  await cold.save();
  const warm = createIndexCache(cwd, output);
  assert.equal(warm.digests.size, 0);
  await warm.forTasks([])(file, "v1", () => assert.fail("unexpected parse"));
  await rm(file);
  assert.equal(await withDependencyCache(hash, warm.digests), expected);
  assert.notEqual(await withDependencyCache(hash), expected);
});

test("index cache replays reads, preserves dates and detects changes and parser upgrades", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-index-"));
  try {
    const file = path.join(cwd, "post.md");
    let parses = 0;
    async function read(version: string) {
      const cache = createIndexCache(cwd, path.join(cwd, "dist"));
      const parse = cache.forTasks([]);
      const { result, tasks } = await runWithTaskLog(() =>
        parse("post.md", version, (text) => {
          parses++;
          return { text, date: new Date(123) };
        })
      );
      assert.deepEqual(tasks, [{ type: "readTextFile", payload: { path: file, type: "" } }]);
      assert.equal(result.date.getTime(), 123);
      await cache.save();
      return result.text;
    }
    await writeFile(file, "one");
    await utimes(file, 1, 1);
    assert.equal(await read("v1"), "one");
    assert.equal(await read("v1"), "one");
    assert.equal(parses, 1);
    await writeFile(file, "two");
    await utimes(file, 1, 1);
    assert.equal(await read("v1"), "two");
    assert.equal(await read("v2"), "two");
    assert.equal(parses, 3);
    await rm(file);
    await assert.rejects(read("v2"), { code: "ENOENT" });
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

test("gustwind-node builds a site from path-based plugins", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-build-"));

  try {
    await mkdir(path.join(cwd, "public"), { recursive: true });
    await writeFile(
      path.join(cwd, "public", "copied.txt"),
      "copied\n",
    );
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies static routes for the Node build test.",
  },
  init() {
    const routes = {
      "/": {
        layout: "Page",
        context: { message: "home" },
      },
      "feed.xml": {
        layout: "Feed",
        context: { message: "feed" },
      },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        if (url === "/") {
          return routes["/"];
        }
        if (url === "/feed.xml/") {
          return routes["feed.xml"];
        }
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "renderer-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Renders simple HTML/XML output for the Node build test.",
  },
  init() {
    return {
      prepareContext({ route, url }) {
        return {
          context: {
            ...(route.context || {}),
            url,
          },
        };
      },
      renderLayout({ route, context, url }) {
        if (url.endsWith(".xml/")) {
          return \`<feed>\${context.message}</feed>\`;
        }

        return \`<html><body><h1>\${route.layout}</h1><p>\${context.message}</p></body></html>\`;
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "assets-plugin.ts"),
      `
import * as path from "node:path";

export const plugin = {
  meta: {
    name: "test-assets-plugin",
    description: "Emits extra output files for the Node build test.",
  },
  init({ cwd, outputDirectory }) {
    return {
      prepareBuild() {
        return [{
          type: "writeTextFile",
          payload: {
            outputDirectory,
            file: path.join("assets", "hello.txt"),
            data: "hello\\n",
          },
        }];
      },
      finishBuild() {
        return [{
          type: "copyFiles",
          payload: {
            inputDirectory: path.join(cwd, "public"),
            outputDirectory,
            outputPath: "copied",
          },
        }];
      },
    };
  },
};
`.trimStart(),
    );

    const outputDirectory = path.join(cwd, "dist");

    await buildNode({
      cwd,
      outputDirectory,
      pluginDefinitions: [
        { path: "./router-plugin.ts", options: {}, module: undefined as never },
        { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
        { path: "./assets-plugin.ts", options: {}, module: undefined as never },
      ],
    });

    assert.equal(
      await readFile(path.join(outputDirectory, "index.html"), "utf8"),
      "<html><body><h1>Page</h1><p>home</p></body></html>",
    );
    assert.equal(
      await readFile(path.join(outputDirectory, "feed.xml"), "utf8"),
      "<feed>feed</feed>",
    );
    assert.equal(
      await readFile(path.join(outputDirectory, "assets", "hello.txt"), "utf8"),
      "hello\n",
    );
    assert.equal(
      await readFile(path.join(outputDirectory, "copied", "copied.txt"), "utf8"),
      "copied\n",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("gustwind-node builds route scripts through Vite assets and manifest output", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-vite-scripts-"));

  try {
    await mkdir(path.join(cwd, "scripts"), { recursive: true });
    await writeFile(
      path.join(cwd, "scripts", "hello.css"),
      "body { color: red; }\n",
    );
    await writeFile(
      path.join(cwd, "scripts", "hello.ts"),
      `
import "./hello.css";

console.log("hello from vite");
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies static routes for the Vite script build test.",
  },
  init() {
    const routes = {
      "/": {
        layout: "Page",
        scripts: [{ name: "hello" }],
      },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        if (url === "/") {
          return routes["/"];
        }
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "renderer-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Renders script/style tags for the Vite script build test.",
  },
  init() {
    return {
      renderLayout({ context }) {
        const styles = (context.styles || []).map(({ href, rel }) =>
          \`<link rel="\${rel}" href="\${href}">\`
        ).join("");
        const scripts = (context.scripts || []).map(({ src, type }) =>
          \`<script type="\${type}" src="\${src}"></script>\`
        ).join("");

        return \`<html><head>\${styles}</head><body>\${scripts}</body></html>\`;
      },
    };
  },
};
`.trimStart(),
    );

    const outputDirectory = path.join(cwd, "dist");

    await buildNode({
      cwd,
      outputDirectory,
      pluginDefinitions: [
        { path: "./router-plugin.ts", options: {}, module: undefined as never },
        { path: path.resolve("plugins/script/mod.ts"), options: { scriptsPath: ["scripts"] }, module: undefined as never },
        { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
      ],
    });

    const html = await readFile(path.join(outputDirectory, "index.html"), "utf8");
    const scriptAssetsManifest = JSON.parse(
      await readFile(
        path.join(outputDirectory, ".gustwind", "script-assets.json"),
        "utf8",
      ),
    );
    const scriptMatch = html.match(/<script type="module" src="([^"]+)"><\/script>/);
    const styleMatch = html.match(/<link rel="stylesheet" href="([^"]+)">/);

    assert.ok(scriptMatch);
    assert.ok(styleMatch);
    assert.match(scriptMatch[1], /^\/assets\/hello-[\w-]+\.js$/);
    assert.match(styleMatch[1], /^\/assets\/hello-[\w-]+\.css$/);
    assert.deepEqual(scriptAssetsManifest.hello, {
      file: scriptMatch[1],
      css: [styleMatch[1]],
    });
    await readFile(path.join(outputDirectory, scriptMatch[1].slice(1)), "utf8");
    await readFile(path.join(outputDirectory, styleMatch[1].slice(1)), "utf8");
    await readFile(path.join(outputDirectory, ".vite", "manifest.json"), "utf8");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("gustwind-node tailwind plugin emits a shared production stylesheet", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-tailwind-build-"));

  try {
    await writeFile(
      path.join(cwd, "tailwind.css"),
      '@import "tailwindcss";\n@source inline("text-red-500");\n',
    );
    await writeFile(
      path.join(cwd, "tailwindSetup.ts"),
      [
        "export default {",
        "  theme: { extend: {} },",
        "  plugins: [],",
        "};",
      ].join("\n"),
    );
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies static routes for Tailwind build testing.",
  },
  init() {
    const routes = {
      "/": {
        layout: "Page",
        context: { message: "home" },
      },
      "docs": {
        layout: "Page",
        context: { message: "docs" },
      },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        if (url === "/") {
          return routes["/"];
        }
        if (url === "/docs/") {
          return routes.docs;
        }
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "renderer-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Renders HTML output for Tailwind build testing.",
  },
  init() {
    return {
      prepareContext({ route, url }) {
        return {
          context: {
            ...(route.context || {}),
            url,
          },
        };
      },
      renderLayout({ context }) {
        return \`<html><head></head><body><div class="text-red-500">\${context.message}</div></body></html>\`;
      },
    };
  },
};
`.trimStart(),
    );

    const outputDirectory = path.join(cwd, "dist");

    await buildNode({
      cwd,
      outputDirectory,
      pluginDefinitions: [
        { path: "./router-plugin.ts", options: {}, module: undefined as never },
        { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
        {
          path: path.resolve("plugins/tailwind/mod.ts"),
          options: {
            cssPath: "./tailwind.css",
            setupPath: "./tailwindSetup.ts",
            stableCssPath: "/assets/site.css",
          },
          module: undefined as never,
        },
      ],
      routeConcurrency: 1,
    });

    const homeMarkup = await readFile(path.join(outputDirectory, "index.html"), "utf8");
    const docsMarkup = await readFile(path.join(outputDirectory, "docs", "index.html"), "utf8");
    const stylesheetHref = homeMarkup.match(/href="\/(tailwind-[0-9a-f]{12}\.css)"/)?.[1];

    assert.ok(stylesheetHref);
    assert.equal(
      docsMarkup.match(/href="\/(tailwind-[0-9a-f]{12}\.css)"/)?.[1],
      stylesheetHref,
    );
    assert.doesNotMatch(homeMarkup, /<style/);
    assert.doesNotMatch(docsMarkup, /<style/);
    assert.match(
      await readFile(path.join(outputDirectory, stylesheetHref), "utf8"),
      /text-red-500/,
    );
    assert.match(
      await readFile(path.join(outputDirectory, "assets", "site.css"), "utf8"),
      /text-red-500/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("gustwind-node can validate generated HTML output", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-build-validate-"));

  try {
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies a route for HTML validation testing.",
  },
  init() {
    const routes = {
      "/": {
        layout: "Page",
      },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        if (url === "/") {
          return routes["/"];
        }
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "renderer-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Renders malformed HTML for validation testing.",
  },
  init() {
    return {
      renderLayout() {
        return "<html><body><a /></body></html>";
      },
    };
  },
};
`.trimStart(),
    );

    await assert.rejects(
      () =>
        buildNode({
          cwd,
          outputDirectory: path.join(cwd, "dist"),
          pluginDefinitions: [
            { path: "./router-plugin.ts", options: {}, module: undefined as never },
            { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
          ],
          validateOutput: true,
          cacheArchive: true,
        }),
      /non-void-html-element-start-tag-with-trailing-solidus/,
    );
    for (const file of ["build-cache.json", "build-cache.tar.br", "build.lock"]) {
      await assert.rejects(stat(path.join(cwd, "dist/.gustwind", file)), { code: "ENOENT" });
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("collection edits invalidate item, collection and link consumers selectively", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-collections-"));
  const outputDirectory = path.join(cwd, "dist");
  try {
    const articles = path.join(cwd, "articles");
    await mkdir(articles);
    for (const slug of ["a", "b", "c"]) await writeFile(path.join(articles, slug), slug);
    await writeFile(path.join(cwd, "routes.json"), JSON.stringify({
      "/": { layout: "Link" },
      unrelated: { layout: "Other" },
      docs: {
        layout: "Index",
        scripts: [{ name: "shared" }],
        expand: {
          matchBy: { name: "posts", indexer: { operation: "list" }, slug: "slug" },
          layout: "Article",
          dataSources: { body: { operation: "article" } },
        },
      },
    }));
    await writeFile(path.join(cwd, "data.ts"), `
      export function init({ load }) {
        let calls = 0;
        return {
          async list() {
            if (++calls > 1) throw Error("index repeated");
            const files = await load.dir({ path: ${JSON.stringify(articles)}, type: "articles" });
            return Promise.all(files.map(async ({ name, path }) =>
              ({ slug: name, text: await load.textFile(path) })));
          },
          article({ text }) { return text; },
        };
      }
    `);
    await writeFile(path.join(cwd, "renderer.ts"), `
      export const plugin = {
        meta: { name: "renderer", description: "Test" },
        init: () => ({
          renderLayout({ route, matchRoute, url }) {
            if (route.layout === "Link") return String(matchRoute.exists("docs/b"));
            if (route.layout !== "Article") return route.layout;
            if (route.scripts[0].name !== "shared") throw Error("missing inherited script");
            if (url === "/docs/a/") return route.context.posts.map(p => p.text).join(",");
            return route.context.body;
          },
        }),
      };
    `);
    const build = async (reuseBeforeMatch: boolean) => {
      const rebuilt: string[] = [];
      await buildNode({
        cwd, outputDirectory,
        onProgress: ({ url, status }) => { if (status === "rebuilt") rebuilt.push(url); },
        pluginDefinitions: [
          {
            path: path.resolve("routers/config-router/mod.ts"), module: undefined as never,
            options: { routesPath: "routes.json", dataSourcesPath: "data.ts", reuseBeforeMatch },
          },
          { path: "./renderer.ts", module: undefined as never, options: {} },
        ],
      });
      return rebuilt.sort();
    };
    for (const early of [true, false]) {
      await writeFile(path.join(articles, "b"), "b");
      await build(early);
      assert.deepEqual(await build(early), []);
      await writeFile(path.join(articles, "b"), "changed");
      assert.deepEqual(await build(early), ["/docs/a/", "/docs/b/"]);
      assert.match(await readFile(path.join(outputDirectory, "docs/a/index.html"), "utf8"), /changed/);
      await rm(path.join(articles, "b"));
      assert.deepEqual(await build(early), ["/", "/docs/a/"]);
      assert.match(await readFile(path.join(outputDirectory, "index.html"), "utf8"), /false/);
      await assert.rejects(stat(path.join(outputDirectory, "docs/b/index.html")), { code: "ENOENT" });
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("config router can reuse tracked inputs before matching and replay shared reads", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-early-match-"));
  const outputDirectory = path.join(cwd, "dist");
  try {
    const shared = path.join(cwd, "shared.txt");
    const page = {
      layout: "Page",
      dataSources: { message: { operation: "read", parameters: [shared] } },
    };
    await writeFile(shared, "first");
    await writeFile(path.join(cwd, "routes.json"), JSON.stringify({ "/": page, docs: page }));
    await writeFile(path.join(cwd, "sources.ts"), `
      export function init({ load }) {
        return { read: load.memoize(path => load.textFile(path)) };
      }
    `);
    await writeFile(path.join(cwd, "renderer.ts"), `
      export const plugin = {
        meta: { name: "renderer", description: "Test" },
        init: () => ({
          renderLayout({ route, matchRoute }) {
            if (!matchRoute.exists("docs") || matchRoute.exists("/docs/missing/")) {
              throw new Error("Incorrect expanded route lookup");
            }
            return "<p>" + route.context.message + "</p>";
          },
        }),
      };
    `);
    const build = (reuseBeforeMatch?: boolean) => buildNode({
      cwd,
      outputDirectory,
      collectBenchmark: true,
      incremental: true,
      routeConcurrency: 2,
      pluginDefinitions: [
        {
          path: path.resolve("routers/config-router/mod.ts"),
          module: undefined as never,
          options: { routesPath: "routes.json", dataSourcesPath: "sources.ts", reuseBeforeMatch },
        },
        { path: "./renderer.ts", module: undefined as never, options: {} },
      ],
    });
    assert.equal((await build(true)).routesBuilt, 2);
    const warm = await build(true);
    assert.equal(warm.cacheHits, 2);
    assert.deepEqual(warm.benchmark?.dataSourceResults, []);
    await writeFile(shared, "second");
    assert.equal((await build(true)).routesBuilt, 2);
    assert.match(await readFile(path.join(outputDirectory, "docs/index.html"), "utf8"), /second/);
    await rm(path.join(outputDirectory, "index.html"));
    const missing = await build(true);
    assert.equal(missing.cacheHits, 1);
    assert.equal(missing.benchmark?.dataSourceResults.length, 1);
    const pagePath = path.join(outputDirectory, "index.html");
    const expected = await readFile(pagePath);
    for (const damaged of [Buffer.alloc(0), Buffer.alloc(expected.length, 65)]) {
      await writeFile(pagePath, damaged);
      assert.equal((await build(true)).cacheHits, 1);
      assert.deepEqual(await readFile(pagePath), expected);
    }
    await utimes(pagePath, 1, 1);
    assert.equal((await build(true)).cacheHits, 2);
    assert.equal((await stat(pagePath)).mtimeMs, 1000);
    assert.equal((await build()).routesBuilt, 2);
    const standard = await build();
    assert.equal(standard.cacheHits, 2);
    assert.equal(standard.benchmark?.dataSourceResults.length, 2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("gustwind-node incrementally rebuilds only routes affected by changed inputs", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-build-incremental-"));

  try {
    await writeFile(path.join(cwd, "home.txt"), "home\n");
    await writeFile(path.join(cwd, "docs.txt"), "docs v1\n");
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
import * as path from "node:path";

export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies routes with route-specific file dependencies.",
  },
  init({ cwd, load }) {
    const routes = {
      "/": { layout: "Page" },
      docs: { layout: "Page" },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      async matchRoute(url) {
        if (url === "/") {
          return {
            ...routes["/"],
            context: {
              marker: "home",
              message: (await load.textFile(path.join(cwd, "home.txt"))).trim(),
            },
          };
        }

        if (url === "/docs/") {
          return {
            ...routes.docs,
            context: {
              marker: "docs",
              message: (await load.textFile(path.join(cwd, "docs.txt"))).trim(),
            },
          };
        }
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "renderer-plugin.ts"),
      `
import * as path from "node:path";
import { readFile, writeFile } from "node:fs/promises";

export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Writes per-route markers so incremental rebuilds are observable.",
  },
  init({ cwd, outputDirectory }) {
    const countsPath = path.join(cwd, "render-counts.json");

    return {
      prepareContext({ route }) {
        return { context: route.context || {} };
      },
      async beforeEachRender({ context }) {
        let counts = {};

        try {
          counts = JSON.parse(await readFile(countsPath, "utf8"));
        } catch {
          counts = {};
        }

        const marker = context.marker;
        counts[marker] = (counts[marker] || 0) + 1;
        await writeFile(countsPath, JSON.stringify(counts), "utf8");

        return [{
          type: "writeTextFile",
          payload: {
            outputDirectory,
            file: path.join("markers", marker + ".txt"),
            data: String(counts[marker]),
          },
        }];
      },
      renderLayout({ context }) {
        return \`<html><body><p>\${context.message}</p></body></html>\`;
      },
    };
  },
};
`.trimStart(),
    );

    const outputDirectory = path.join(cwd, "dist-a");
    const secondOutputDirectory = path.join(cwd, "dist-b");
    const pluginDefinitions = [
      { path: "./router-plugin.ts", options: {}, module: undefined as never },
      { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
    ];

    const firstBuild = await buildNode({
      cwd,
      outputDirectory,
      pluginDefinitions,
      routeConcurrency: 1,
      cacheArchive: true,
    });

    assert.equal(firstBuild.cacheHits, 0);
    assert.equal(firstBuild.routesBuilt, 2);
    assert.equal(
      await readFile(path.join(outputDirectory, "markers", "home.txt"), "utf8"),
      "1",
    );
    assert.equal(
      await readFile(path.join(outputDirectory, "markers", "docs.txt"), "utf8"),
      "1",
    );
    const firstManifest = JSON.parse(
      await readFile(path.join(outputDirectory, CACHE_MANIFEST_PATH), "utf8"),
    );

    assert.equal(firstManifest.schemaVersion, 6);
    assert.ok(!JSON.stringify(firstManifest).includes('"stamp":'));
    assert.deepEqual(
      firstManifest.routes["/"].dependencyTasks.map((id: number) => firstManifest.tasks[id].payload.path),
      ["home.txt"],
    );
    assert.deepEqual(
      firstManifest.routes["/docs/"].dependencyTasks.map((id: number) => firstManifest.tasks[id].payload.path),
      ["docs.txt"],
    );

    const archive = path.join(outputDirectory, firstManifest.archive.path);
    const original = await readFile(archive);
    await utimes(archive, 1, 1);
    const rebuild = () => buildNode({ cwd, outputDirectory, pluginDefinitions, cacheArchive: true });
    assert.equal((await rebuild()).cacheHits, 2);
    assert.equal((await stat(archive)).mtimeMs, 1000);
    await writeFile(archive, Buffer.alloc(original.length));
    await utimes(archive, 1, 1);
    assert.equal((await rebuild()).cacheHits, 2);
    assert.deepEqual(await readFile(archive), original);
    await rm(archive);
    assert.equal((await rebuild()).cacheHits, 2);
    assert.deepEqual(await readFile(archive), original);
    const local = await buildNode({ cwd, outputDirectory: "dist-a", pluginDefinitions });
    assert.equal(local.cacheHits, 2);
    await assert.rejects(stat(archive), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(path.join(outputDirectory, CACHE_MANIFEST_PATH), "utf8")).archive, undefined);
    assert.equal((await rebuild()).cacheHits, 2);
    assert.deepEqual(await readFile(archive), original);

    await writeFile(path.join(cwd, "docs.txt"), "docs v2\n");

    const secondBuild = await buildNode({
      cwd,
      cacheFrom: outputDirectory,
      outputDirectory: secondOutputDirectory,
      pluginDefinitions,
      routeConcurrency: 1,
    });

    assert.equal(secondBuild.cacheHits, 1);
    assert.equal(secondBuild.routesBuilt, 1);
    assert.equal(
      await readFile(path.join(secondOutputDirectory, "markers", "home.txt"), "utf8"),
      "1",
    );
    assert.equal(
      await readFile(path.join(secondOutputDirectory, "markers", "docs.txt"), "utf8"),
      "2",
    );
    assert.match(
      await readFile(path.join(secondOutputDirectory, "docs", "index.html"), "utf8"),
      /docs v2/,
    );
    assert.match(
      await readFile(path.join(secondOutputDirectory, "index.html"), "utf8"),
      /home/,
    );
    await readFile(path.join(secondOutputDirectory, CACHE_MANIFEST_PATH), "utf8");
    const marker = path.join(outputDirectory, "markers/home.txt");
    await writeFile(marker, "X");
    const repair = await buildNode({ cwd, outputDirectory: secondOutputDirectory, pluginDefinitions,
      cacheFrom: outputDirectory, routeConcurrency: 1 });
    assert.equal(repair.cacheHits, 0); // Corrupt home marker and changed docs input.
    assert.notEqual(await readFile(path.join(secondOutputDirectory, "markers/home.txt"), "utf8"), "X");
    await buildNode({ cwd, outputDirectory, pluginDefinitions, incremental: false });
    await assert.rejects(stat(archive), { code: "ENOENT" });
    await assert.rejects(stat(path.join(outputDirectory, CACHE_MANIFEST_PATH)), { code: "ENOENT" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("gustwind-node reuses remote incremental cache outputs without HEAD checks", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-build-remote-cache-"));
  const originalFetch = globalThis.fetch;

  try {
    await writeFile(path.join(cwd, "home.txt"), "home\n");
    await writeFile(path.join(cwd, "docs.txt"), "docs\n");
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
import * as path from "node:path";
import { existsSync } from "node:fs";

export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies routes with route-specific file dependencies.",
  },
  init({ cwd, load }) {
    const routes = {
      "/": { layout: "Page" },
      docs: { layout: "Page" },
    };

    return {
      getAllRoutes() {
        if (existsSync(path.join(cwd, "omit-docs"))) delete routes.docs;
        return { routes, tasks: [] };
      },
      async matchRoute(url) {
        if (url === "/") {
          return {
            ...routes["/"],
            context: {
              marker: "home",
              message: (await load.textFile(path.join(cwd, "home.txt"))).trim(),
            },
          };
        }

        if (url === "/docs/") {
          return {
            ...routes.docs,
            context: {
              marker: "docs",
              message: (await load.textFile(path.join(cwd, "docs.txt"))).trim(),
            },
          };
        }
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "renderer-plugin.ts"),
      `
import * as path from "node:path";
import { readFile, writeFile } from "node:fs/promises";

export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Writes per-route markers so remote cache reuse is observable.",
  },
  init({ cwd, outputDirectory }) {
    const countsPath = path.join(cwd, "render-counts.json");

    return {
      prepareContext({ route }) {
        return { context: route.context || {} };
      },
      async beforeEachRender({ context }) {
        let counts = {};

        try {
          counts = JSON.parse(await readFile(countsPath, "utf8"));
        } catch {
          counts = {};
        }

        const marker = context.marker;
        if (context.message === "edited home") {
          for (const name of ["index.html", "markers/home.txt"]) {
            const existing = await readFile(path.join(outputDirectory, name)).catch(() => undefined);
            if (existing) throw new Error("Ineligible output extracted: " + name);
          }
        }
        counts[marker] = (counts[marker] || 0) + 1;
        await writeFile(countsPath, JSON.stringify(counts), "utf8");

        return [{
          type: "writeTextFile",
          payload: {
            outputDirectory,
            file: path.join("markers", marker + ".txt"),
            data: String(counts[marker]),
          },
        }];
      },
      renderLayout({ context }) {
        return \`<html><body><p>\${context.message}</p></body></html>\`;
      },
    };
  },
};
`.trimStart(),
    );

    const outputDirectory = path.join(cwd, "dist-a");
    const remoteOutputDirectory = path.join(cwd, "dist-remote");
    const fallbackOutputDirectory = path.join(cwd, "dist-fallback");
    const pluginDefinitions = [
      { path: "./router-plugin.ts", options: {}, module: undefined as never },
      { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
    ];

    await buildNode({
      cwd,
      outputDirectory,
      pluginDefinitions,
      routeConcurrency: 1,
      cacheArchive: true,
    });

    const requestedMethods: string[] = [];
    const requestedPaths: string[] = [];
    let missingArchive = false;
    let corruptArchive = false;
    let incompleteArchive = false;
    const emptyTar = brotliCompressSync(Buffer.alloc(1024));
    let missingRemotePath: string | undefined;

    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input));
      const outputPath = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
      const method = init?.method?.toString().toUpperCase() ?? "GET";

      requestedMethods.push(method);
      requestedPaths.push(outputPath);

      if (method === "HEAD") {
        return new Response(null, { status: 500 });
      }

      if (missingArchive && outputPath === ".gustwind/build-cache.tar.br") {
        return new Response("missing", { status: 404, statusText: "Not Found" });
      }
      if (corruptArchive && outputPath === ".gustwind/build-cache.tar.br") {
        return new Response("corrupt");
      }
      if (incompleteArchive) {
        if (outputPath === ".gustwind/build-cache.tar.br") return new Response(emptyTar);
        if (outputPath === ".gustwind/build-cache.json") {
          const manifest = JSON.parse(await readFile(path.join(outputDirectory, outputPath), "utf8"));
          manifest.archive.hash = "sha256-" + createHash("sha256").update(emptyTar).digest("base64");
          return Response.json(manifest);
        }
      }

      if (outputPath === missingRemotePath) {
        return new Response("missing", { status: 404, statusText: "Not Found" });
      }

      try {
        return new Response(
          await readFile(path.join(outputDirectory, outputPath)),
          { status: 200 },
        );
      } catch {
        return new Response("missing", { status: 404, statusText: "Not Found" });
      }
    }) as typeof fetch;

    const remoteBuild = await buildNode({
      cwd,
      cacheFrom: "https://cache.example",
      outputDirectory: remoteOutputDirectory,
      pluginDefinitions,
      routeConcurrency: 1,
    });

    assert.equal(remoteBuild.cacheHits, 2);
    assert.equal(remoteBuild.routesBuilt, 0);
    assert.deepEqual([...new Set(requestedMethods)], ["GET"]);
    assert.deepEqual(requestedPaths, [
      ".gustwind/build-cache.json",
      ".gustwind/build-cache.tar.br",
    ]);
    assert.equal(
      await readFile(path.join(remoteOutputDirectory, "markers", "home.txt"), "utf8"),
      "1",
    );
    assert.equal(
      await readFile(path.join(remoteOutputDirectory, "markers", "docs.txt"), "utf8"),
      "1",
    );

    await writeFile(path.join(cwd, "omit-docs"), "");
    const reduced = await buildNode({
      cwd, cacheFrom: "https://cache.example", outputDirectory: remoteOutputDirectory,
      pluginDefinitions, routeConcurrency: 1,
    });
    assert.equal(reduced.cacheHits, 1);
    assert.deepEqual(requestedPaths.slice(2), [".gustwind/build-cache.json", ".gustwind/build-cache.tar.br"]);
    for (const name of ["docs/index.html", "markers/docs.txt"]) {
      await assert.rejects(stat(path.join(remoteOutputDirectory, name)), { code: "ENOENT" });
    }
    await rm(path.join(cwd, "omit-docs"));
    corruptArchive = true;
    const restored = await buildNode({
      cwd, cacheFrom: "https://cache.example", outputDirectory: remoteOutputDirectory,
      pluginDefinitions, routeConcurrency: 1,
    });
    assert.equal(restored.cacheHits, 2);
    assert.deepEqual(requestedPaths.slice(-4), ["index.html", "markers/home.txt", "docs/index.html", "markers/docs.txt"]);
    corruptArchive = false;
    incompleteArchive = true;
    const incomplete = await buildNode({
      cwd, cacheFrom: "https://cache.example", outputDirectory: remoteOutputDirectory,
      pluginDefinitions, routeConcurrency: 1,
    });
    assert.equal(incomplete.cacheHits, 2);
    assert.deepEqual(requestedPaths.slice(-4), ["index.html", "markers/home.txt", "docs/index.html", "markers/docs.txt"]);
    incompleteArchive = false;
    requestedMethods.length = 0;
    requestedPaths.length = 0;
    missingArchive = true;
    missingRemotePath = "markers/home.txt";

    const fallbackBuild = await buildNode({
      cwd,
      cacheFrom: "https://cache.example",
      outputDirectory: fallbackOutputDirectory,
      pluginDefinitions,
      routeConcurrency: 1,
    });

    assert.equal(fallbackBuild.cacheHits, 1);
    assert.equal(fallbackBuild.routesBuilt, 1);
    assert.deepEqual([...new Set(requestedMethods)], ["GET"]);
    assert.deepEqual(requestedPaths, [
      ".gustwind/build-cache.json",
      ".gustwind/build-cache.tar.br",
      "index.html",
      "markers/home.txt",
      "docs/index.html",
      "markers/docs.txt",
    ]);
    assert.equal(
      await readFile(path.join(fallbackOutputDirectory, "markers", "home.txt"), "utf8"),
      "2",
    );
    assert.equal(
      await readFile(path.join(fallbackOutputDirectory, "markers", "docs.txt"), "utf8"),
      "1",
    );
    requestedPaths.length = 0;
    missingArchive = false;
    const changed = await buildNode({
      cwd, outputDirectory: remoteOutputDirectory, cacheFrom: "https://cache.example",
      pluginDefinitions: pluginDefinitions.map((plugin) => ({ ...plugin, options: { changed: true } })),
      routeConcurrency: 1,
    });
    assert.equal(changed.routesBuilt, 2);
    assert.deepEqual(requestedPaths, [".gustwind/build-cache.json"]);
    const remote = () => buildNode({
      cwd, outputDirectory: remoteOutputDirectory, cacheFrom: "https://cache.example",
      pluginDefinitions, routeConcurrency: 1,
    });
    requestedPaths.length = 0;
    await writeFile(path.join(cwd, "home.txt"), "edited home");
    const mixed = await remote();
    assert.equal(mixed.cacheHits, 1);
    assert.deepEqual(requestedPaths, [".gustwind/build-cache.json", ".gustwind/build-cache.tar.br"]);
    assert.match(await readFile(path.join(remoteOutputDirectory, "index.html"), "utf8"), /edited home/);
    requestedPaths.length = 0;
    await writeFile(path.join(cwd, "docs.txt"), "edited docs");
    assert.equal((await remote()).routesBuilt, 2);
    assert.deepEqual(requestedPaths, [".gustwind/build-cache.json"]);
    // Exercise the file-backed tar reader and multiple offsets.
    await writeFile(path.join(cwd, "home.txt"), "x".repeat(4 * 1024 ** 2));
    await buildNode({ cwd, outputDirectory, pluginDefinitions, routeConcurrency: 1, cacheArchive: true });
    requestedPaths.length = 0;
    assert.equal((await remote()).cacheHits, 2);
    assert.deepEqual(requestedPaths, [".gustwind/build-cache.json", ".gustwind/build-cache.tar.br"]);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("gustwind-node incrementally rebuilds only routes affected by component dependency changes", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-build-components-"));

  try {
    const componentsDirectory = path.join(cwd, "components");
    await mkdir(componentsDirectory, { recursive: true });
    await writeFile(
      path.join(cwd, "globalUtilities.ts"),
      [
        "function init() {",
        "  return {};",
        "}",
        "export { init };",
      ].join("\n"),
    );
    await writeFile(
      path.join(componentsDirectory, "SharedShell.html"),
      `<main class="shell" &children="(get props children)"></main>`,
    );
    await writeFile(
      path.join(componentsDirectory, "HomeOnly.html"),
      `<p>home component</p>`,
    );
    await writeFile(
      path.join(componentsDirectory, "DocsOnly.html"),
      `<p>docs v1</p>`,
    );
    await writeFile(
      path.join(componentsDirectory, "HomeLayout.html"),
      `<html><body><SharedShell><HomeOnly></HomeOnly></SharedShell></body></html>`,
    );
    await writeFile(
      path.join(componentsDirectory, "DocsLayout.html"),
      `<html><body><SharedShell><DocsOnly></DocsOnly></SharedShell></body></html>`,
    );
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies routes for component dependency invalidation testing.",
  },
  init() {
    const routes = {
      "/": { layout: "HomeLayout" },
      docs: { layout: "DocsLayout" },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        if (url === "/") {
          return routes["/"];
        }

        if (url === "/docs/") {
          return routes.docs;
        }
      },
    };
  },
};
`.trimStart(),
    );

    const outputDirectory = path.join(cwd, "dist-a");
    const secondOutputDirectory = path.join(cwd, "dist-b");
    const pluginDefinitions = [
      { path: "./router-plugin.ts", options: {}, module: undefined as never },
      {
        path: path.resolve("plugins/meta/mod.ts"),
        options: { meta: { siteName: "Gustwind" } },
        module: undefined as never,
      },
      {
        path: path.resolve("renderers/htmlisp-renderer/mod.ts"),
        options: {
          components: [{ path: "./components" }],
          globalUtilitiesPath: "./globalUtilities.ts",
        },
        module: undefined as never,
      },
    ];

    const firstBuild = await buildNode({
      cwd,
      outputDirectory,
      pluginDefinitions,
      routeConcurrency: 1,
    });

    assert.equal(firstBuild.cacheHits, 0);
    assert.equal(firstBuild.routesBuilt, 2);
    assert.match(
      await readFile(path.join(outputDirectory, "index.html"), "utf8"),
      /home component/,
    );
    assert.match(
      await readFile(path.join(outputDirectory, "docs", "index.html"), "utf8"),
      /docs v1/,
    );
    const firstManifest = JSON.parse(
      await readFile(path.join(outputDirectory, CACHE_MANIFEST_PATH), "utf8"),
    );

    assert.equal(firstManifest.schemaVersion, 6);
    assert.equal(firstManifest.tasks.filter((task: { payload: { path: string } }) =>
      task.payload.path === "components/SharedShell.html").length, 1);
    assert.deepEqual(
      firstManifest.routes["/docs/"].dependencyTasks.map((id: number) => firstManifest.tasks[id].payload.path),
      [
        "components/DocsLayout.html",
        "components/DocsOnly.html",
        "components/SharedShell.html",
      ],
    );

    await writeFile(
      path.join(componentsDirectory, "DocsOnly.html"),
      `<p>docs v2</p>`,
    );

    const secondBuild = await buildNode({
      cwd,
      cacheFrom: outputDirectory,
      outputDirectory: secondOutputDirectory,
      pluginDefinitions,
      routeConcurrency: 1,
    });

    assert.equal(secondBuild.cacheHits, 1);
    assert.equal(secondBuild.routesBuilt, 1);
    assert.equal(
      await readFile(path.join(secondOutputDirectory, "index.html"), "utf8"),
      await readFile(path.join(outputDirectory, "index.html"), "utf8"),
    );
    assert.match(
      await readFile(path.join(secondOutputDirectory, "docs", "index.html"), "utf8"),
      /docs v2/,
    );
    await readFile(path.join(secondOutputDirectory, CACHE_MANIFEST_PATH), "utf8");
    const utility = path.join(componentsDirectory, "DocsOnly.server.ts");
    const rebuild = () => buildNode({ cwd, outputDirectory: secondOutputDirectory, pluginDefinitions });
    await writeFile(utility, "export function init() { return {}; }");
    assert.equal((await rebuild()).routesBuilt, 1);
    assert.equal((await rebuild()).routesBuilt, 0);
    await rm(utility);
    assert.equal((await rebuild()).routesBuilt, 1);
    await writeFile(path.join(componentsDirectory, "DocsOnly.html"), "<MissingCard />");
    await assert.rejects(rebuild(), /MissingCard.*DocsLayout.*\/docs\/.*Check component names/);
    await writeFile(path.join(componentsDirectory, "MissingCard.html"), "<p>Recovered</p>");
    await rebuild();
    assert.match(await readFile(path.join(secondOutputDirectory, "docs/index.html"), "utf8"), /Recovered/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("gustwind-node builds independent routes faster with route concurrency", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-build-parallel-"));

  try {
    await writeFile(
      path.join(cwd, "router-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies multiple routes for concurrency testing.",
  },
  init() {
    const routes = {
      "/": { layout: "Page", context: { message: "home" } },
      docs: { layout: "Page", context: { message: "docs" } },
      blog: { layout: "Page", context: { message: "blog" } },
      about: { layout: "Page", context: { message: "about" } },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        if (url === "/") {
          return routes["/"];
        }

        if (url === "/docs/") {
          return routes.docs;
        }

        if (url === "/blog/") {
          return routes.blog;
        }

        if (url === "/about/") {
          return routes.about;
        }
      },
    };
  },
};
`.trimStart(),
    );
    await writeFile(
      path.join(cwd, "renderer-plugin.ts"),
      `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Adds predictable async route render delay for concurrency testing.",
  },
  init() {
    return {
      async renderLayout({ context }) {
        await new Promise((resolve) => setTimeout(resolve, 80));

        return \`<html><body><p>\${context.message}</p></body></html>\`;
      },
    };
  },
};
`.trimStart(),
    );

    const pluginDefinitions = [
      { path: "./router-plugin.ts", options: {}, module: undefined as never },
      { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
    ];

    await buildNode({
      cwd,
      incremental: false,
      outputDirectory: path.join(cwd, "warmup"),
      pluginDefinitions,
      routeConcurrency: 4,
    });

    const sequentialStart = performance.now();
    await buildNode({
      cwd,
      incremental: false,
      outputDirectory: path.join(cwd, "sequential"),
      pluginDefinitions,
      routeConcurrency: 1,
    });
    const sequentialDuration = performance.now() - sequentialStart;

    const parallelStart = performance.now();
    await buildNode({
      cwd,
      incremental: false,
      outputDirectory: path.join(cwd, "parallel"),
      pluginDefinitions,
      routeConcurrency: 4,
    });
    const parallelDuration = performance.now() - parallelStart;

    assert.ok(
      parallelDuration < sequentialDuration * 0.75,
      `expected parallel build (${parallelDuration} ms) to improve over sequential build (${sequentialDuration} ms)`,
    );
    assert.ok(
      parallelDuration < sequentialDuration - 120,
      `expected parallel build (${parallelDuration} ms) to save substantial time over sequential build (${sequentialDuration} ms)`,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
