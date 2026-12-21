# Gustwind

Gustwind is a Node.js-powered website creator that allows component-oriented development of large-scale sites using HTMLisp, a variant of HTML. Conceptually, it is split as follows:

* **Development mode** lets you preview the site and modify page definitions to commit later
* **Production mode** generates pure static HTML with CSS inlined to the files
* **HTMLisp** is the default option for [templating](https://gustwind.js.org/templating/) and component definitions
* **Data sources** define how information is brought to a site
* **Route definition** binds it all together and allows connecting data sources to specific routes
* **Plugin system** allows replacing any part of the system to fit custom requirements
* **Integrated HTML validation** catches malformed HTML in built output before deployment

Please see the documentation to learn more about the concepts.

For the agreed 1.x support boundaries and known declaration gaps, see
the [public API inventory](PUBLIC_API.md).

## Getting started

Use Node.js 24.15+ on the 24.x line or Node.js 26 LTS. Start with the
[first site](examples/first-site/README.md), which uses the npm package and
includes a minimal page, Markdown content and a production build with CSS,
search, a sitemap and a social image. Gustwind is pre-1.0.

## Data flow

Gustwind accepts TypeScript, Markdown, and HTMLisp definitions. Then, the build process emits HTML and JavaScript. Note that you can replace many aspects of the system by using plugins to fit your requirements. The image below describes the basic idea:

![Gustwind data flow](./assets/gustwind-flow.svg)

It's possible to customize the input formats and it can load data from asynchronous sources, say GraphQL APIs, so Gustwind can be used with headless content APIs.

## Server-Side Rendering (SSR)

Although Gustwind was designed mainly with Static Site Generation (SSG) in mind, portions of it can be used in a server environment. There's for example a simplified version of the router designed for this purpose, and the default templating solution works both in server and client as it is light by design.

## HTML validation

Gustwind exposes HTML validation directly through its Node integration. Use `gustwind --validate --input ./build` to validate an existing build, or `gustwind --build --validate` to make validation part of the build itself.

The same capability is also available through the published Node API, so integrations built on top of Gustwind can validate generated output without shelling out to a separate tool.

## Example sites

Given Gustwind is still in a rapid development phase, the APIs change every once in a while. The [source of this site](https://github.com/gustwindjs/gustwind) is the most up to date resource, and I've listed other examples below:

* [jster.net](https://jster.net/) - [Source](https://github.com/jsterlibs/website-v2)
* [sidewind.js.org](https://sidewind.js.org/) - [Source](https://github.com/survivejs/sidewind)
* [dragjs](http://bebraw.github.io/dragjs/) - [Source](https://github.com/bebraw/dragjs)
* [Future Frontend](https://futurefrontend.com/) - [Source](https://github.com/ReactFinland/future-frontend-site)
* [SurviveJS](https://survivejs.com) - [Source](https://github.com/survivejs/website-v3)

## Performance

Gustwind can now emit structured build benchmark data through its Node CLI. Run `gustwind --benchmark` or `npm run benchmark:build` to build the site and write `benchmark-results.json` with total wall-clock build time, route count, per-route timings, percentile timings, and peak RSS memory usage.

The same metrics are available through `buildNode({ collectBenchmark: true, ... })` in the published Node API, so integrations can capture benchmark data without shelling out.

Incremental builds write `build/.gustwind/build-cache.json`. Add `--cache-archive` (`cacheArchive: true` in `buildNode`) to also write `build/.gustwind/build-cache.tar.br` for publication. The release and Netlify commands enable this. A subsequent local build drops the archive, and `--no-incremental` removes both files. Relative output paths resolve from the project directory; absolute paths are used directly.

Cache schema 6 requires a one-time rebuild from older manifests. The compact manifest stores shared dependency tasks once and records file sizes and SHA-256 digests for pages and auxiliary files. Filesystem timestamps and identities stay in the project's private `.gustwind/indexes` directory. Missing or changed local metadata triggers content verification. Files restored from another directory or URL always undergo content verification. Missing or damaged files trigger a rebuild of the owning route.

Use a dedicated build directory. If it contains files outside `.gustwind`
and the local manifest is missing, incompatible or damaged, Gustwind stops.
Back up anything you need, then run `gustwind --build --clean` (`clean: true`
in `buildNode`) to clear the output and start a fresh incremental cache.
`--no-incremental` (`incremental: false`) also authorizes clearing the output
but leaves no manifest. A remote cache cannot authorize deletion. With a valid local
manifest, deleting a route removes its files only if their contents still
match the recorded digests. A build takes the output lock before reading
the cache and replaces the manifest atomically after requested HTML validation
passes. The site files themselves are updated in place. After a failed build,
rerun it successfully before deploying the directory.

The route cache includes plugin paths, order, parallel initialization settings and options. Object key order is ignored; array order matters. Changing a setting invalidates the site's pages. Programmatic builds with inline plugins or options such as functions skip page reuse because their behavior cannot be fingerprinted reliably. Use file-backed plugins with plain JSON options for reusable builds.

The global fingerprint also covers the project root's `package.json`, `tsconfig.json` and npm, pnpm, Yarn, Bun and Deno lockfiles. Module tracking checks the package manifests of resolvable bare imports. If you patch installed package code without changing its manifest or a lockfile, force a fresh build. HTTP restores compare the global fingerprint before requesting the archive or individual outputs. A missing or incompatible fingerprint triggers a rebuild.

Incremental builds use the private index to validate package and lockfile digests and track directory copies, build-wide write tasks, cached Vite assets and Pagefind files. The build skips unchanged writes and repairs missing or modified outputs. When a plugin or file disappears, cleanup removes its previous output only if the destination still matches the recorded file. Direct writes by third-party plugins are outside this tracking. Run a full build to remove untracked leftovers after clearing the private index.

For remote archives with at least 32 routes, Gustwind samples up to eight sections of the route list, varying the offset within each section. If at most two samples qualify, it estimates the cost of individual requests using observed hits, output sizes, request times and route concurrency. The estimate updates as workers cover more routes and assumes 10 MB/s when comparing latency with the compressed archive size. A failed individual request also triggers archive fallback. Older manifests without an archive size keep using individual requests for sparse hits. Gustwind keeps decompressed archives up to 4 MiB in memory and uses a private temporary file for larger archives.

Concurrent client builds stage files in separate directories and serialize publication. A second writer reuses an intact cache with identical contents. A damaged entry is replaced with the complete staged directory.

Vite's persistent cache records content digests for the manifest and its assets. A missing integrity record, damaged manifest or failed asset verification triggers a fresh client build. Cached Tailwind CSS and OpenGraph images use SHA-256 sidecars. Missing or damaged entries are regenerated, including older entries without checksums. Incremental builds also index local HTML component sources and OpenGraph layouts. The synchronous HTMLisp renderer, script context and OpenGraph rendering modules load on demand.

Use `--bundle-plugins` (`bundlePlugins: true` in `buildNode`) to precompile project-local plugins into shared ESM files in `.gustwind/plugins` during incremental builds. The first run invokes esbuild. Later runs check the input and output files, configuration and project dependency fingerprint before reusing them. Package imports remain external. Use this option for plugins that can be bundled: `import.meta.url` points to the generated module, and package resolution starts there. Remote or out-of-project plugin entries use the source loader. Full builds use source modules.

Publishing a new bundle or switching an incremental output back to source modules releases its previous files. Other output directories retain their shared chunks. Cleanup skips files without ownership records, including legacy bundles. To reset the entire bundle cache, delete `.gustwind/plugins` while builds are stopped.

When the previous build cache is still valid, `npm run build` rebuilds only the routes whose observed inputs changed and keeps unaffected route output in place. The cache now tracks layout and component dependencies separately, so changing a component only invalidates the routes that actually render through it instead of forcing a whole-site rebuild. Use `gustwind --build --cache-from ./previous-build` to import cached route output from another local build directory, or point `--cache-from` at a published site URL that exposes the same `/.gustwind/build-cache.json` file. URL cache sources prefer the compressed archive when available, then fall back to per-output restore for older caches or failed archive fetches. Use `gustwind --build --no-incremental` if you want to force a fully fresh rebuild.

Production builds also render independent routes with bounded concurrency, defaulting to `available CPUs - 1` to keep the machine responsive without underutilizing it. Use `gustwind --route-concurrency <count>` or `buildNode({ routeConcurrency: <count>, ... })` when you want a fixed benchmark setting across machines.

The config router supports `reuseBeforeMatch: true` for deterministic, file-backed sites. This site enables it in both plugin configurations. Gustwind checks the expanded route, recorded dependencies and outputs before resolving page data. Route discovery still runs so that added and deleted pages are detected. Leave this option off for data from APIs, clocks, environment variables or other untracked inputs. Multiple routers, dynamic routes and shared data-source memoization keep the regular match-first behavior.

Use `load` for every file dependency. A page's `load.dir` tracks directory membership, including extension and recursion filters. Read file contents through `load.textFile` or `load.json` so edits invalidate that page. In Node, `load.memoize(fn)` caches an asynchronous function of one string key and records its reads for each calling route. If expanded pages only need the index and their own data, set `expand.inheritDataSources` to `false` to skip resolving the parent's data sources during expansion. The default is `true`.

For expensive collection parsers, incremental Node builds provide `load.indexFile(path, "posts:v1", parse)`. Use a pure function of the UTF-8 text that returns V8-serializable data, and change the version whenever parsing rules change. Fall back to `parse(await load.textFile(path))` when `load.indexFile` is unavailable. The site uses this for Markdown front matter. Discovery still lists files and checks file identity, size, modification time and change time. Only files checked during the current build share their byte digests with dependency hashing. Parsed data and module dependency lists live in the project's `.gustwind/indexes` directory, keyed by output path. Delete this directory to reset the index cache. Use `--no-incremental` on filesystems where edits may leave all those attributes unchanged.

The production config router matches against the expanded routes. With a single config router, incremental builds track which pages read inherited arrays (including iteration and length), check link existence or match other routes. Treat shared index data as immutable. Incremental builds use array proxies for tracking; copy arrays with `Array.from` before passing them to `structuredClone`.

`emitAllRoutes: "compact"` writes shared parent data once in `routes.json`. This site uses that format. Import `deserializeRoutes` from `gustwind/routers/config-router` and pass it the JSON text to read either format. Use `emitAllRoutes: true` for consumers that expect a plain route map from `JSON.parse`.

Use `gustwind --build --progress` or `npm run build -- --progress` to print route completion counts while a production build runs.

`npm run watch:build` keeps a Node process ready for incremental builds of this project into `./build`. It batches changes for 75 ms and runs one build at a time. Content edits reuse the worker. Code and configuration changes restart it, including edits to transitive modules within the project. Workers also restart after failures, 50 builds or 512 MiB RSS. Restart the watcher manually after changing dependencies outside the project or in `node_modules`.

Use `npm run build:session` for on-demand builds with the same worker. Press Enter or send `build` on its own line for each build. `restart` replaces the worker and builds, and `quit` or EOF drains queued requests before exiting. File changes alone do not trigger builds in this mode. A failed request sets a nonzero session exit status.

Both workers keep parsed module dependencies for watched project code across content edits. This relies on filesystem change notifications. Use `restart` after dependency installation, symlink target changes or missed events. One-shot builds still check file metadata on every run. Entire `import type` and `export type` declarations are excluded from runtime dependency traversal.

The site indexes Markdown paths and front matter. Article bodies are read when rendering the article. Set `routesOnly: true` on the sitemap plugin to use rendered paths and cached robots flags. Leave it off to include HTML or XML copied into the output by other plugins.

This site enables `cacheContent` for Tailwind and `cacheModules` for scripts. These options use the same file metadata checks as `load.indexFile`. Only enable `cacheContent` for deterministic setup modules whose content patterns depend on tracked files. The site uses `source(none)` and explicit HTML, JavaScript and TypeScript globs relative to `site/tailwindSetup.ts` to keep generated output out of source discovery. Include any new class sources in those globs. The cache includes the npm lockfile, and changes to generated asset names invalidate page output.

`npm run build` skips Pagefind indexing and Open Graph image generation. Use `npm run build:release` for deployment, browser tests, and previews that need search or social images. The OG plugin caches PNGs in `.gustwind/persistent-assets/og` by rendered SVG and Sharp versions. Clear this directory and run a full release build after changing system fonts.

Node builds run `afterWrite` hooks after `finishBuild` tasks have written files and copied assets have been synchronized. Pagefind uses this phase so copied HTML additions, edits and deletions appear in search immediately. Incremental release builds keep one Pagefind snapshot per output directory in `.gustwind/pagefind`. HTML paths and contents, the Pagefind version and `writeUiAssets` determine reuse. A small metadata file lets unchanged builds skip reading the binary snapshot and published search files. Missing or modified files are restored from the snapshot. Full builds always run Pagefind.

Set `parallelInit: true` beside `path` on consecutive plugin definitions to import them together and initialize independent plugins concurrently. Within a group, each plugin waits for its `meta.dependsOn` prerequisites. Registration and task collection follow configuration order. Leave this flag off for plugins with order-sensitive module side effects or undeclared initialization dependencies. Independent `prepareBuild` and `finishBuild` hooks also run in dependency layers.

During static builds with the config router, `matchRoute.exists?.(url)` checks the expanded routes without loading page data. It returns `true` or `false` for known static paths and `undefined` when a full lookup is needed. See `site/components/SiteLink.server.ts` for an example that falls back to `matchRoute(url)`.

`--benchmark` defaults to a full rebuild. Add `--incremental` and run twice against the same output directory to measure reuse. The JSON includes `cacheHits` and `routesBuilt`. With `--cache-archive`, unchanged builds reuse the verified archive digest while its file identity, size and timestamps match. Changed archives are rehashed and damaged or missing ones are regenerated.

Benchmark JSON includes `cliTimingsMs`. `processToMain` and `processToReport` measure elapsed time from Node startup to CLI entry and report generation respectively. The build import and plugin configuration run concurrently, so their times overlap. Other fields cover dispatch, build configuration and cache discovery, output locking, private index loading and cleanup. External wall time also includes report writing and process exit.

`npm run benchmark:scenarios` compares fresh, unchanged, single-page, shared-component, and full builds on a temporary 50-page site. On 1,000 pages it checks selective repair, deterministic publication and restoration over loopback HTTP with dense, sparse, clustered and zero hits, including the archive byte limit. The benchmarks also cover collection edits and 500 copied assets. `reports/benchmark-scenarios.json` includes CLI time, internal build time and peak RSS.

Sample benchmark for this repository on April 13, 2026. These numbers are machine-dependent and should be treated as an example, not a guarantee:

| Metric | Sample |
| --- | ---: |
| Routes built | 14 |
| Total build time | 206.669 ms |
| Average route time | 26.698 ms |
| p50 route time | 12.426 ms |
| p95 route time | 59.364 ms |
| Peak RSS memory | 175.7 MB |
| Fastest route | `/routing/` in 1.999 ms |
| Slowest route | `/blog/more/` in 59.364 ms |

## Earlier related work

* [Tailspin](https://github.com/survivejs/tailspin) was an experimental site generator built with partially the same technology. In this project, the ideas have been largely re-implemented and taken further. In some ways, Tailspin went further, though, as it implemented component level introspection (types) and editors while allowing JSX syntax.
* [Antwar](https://antwar.js.org/) was a React-based static site generator. The experiences with Antwar over years, have been put to good use in this project.
