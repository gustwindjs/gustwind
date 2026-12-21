# Gustwind 1.x compatibility policy

This inventory records the agreed scope for 1.0, based on the package builds
at `a825b031`. Gustwind is still at 0.x. The guarantees take effect at 1.0;
the gaps below must be addressed before the release candidate.

## What upgrades should preserve

- **Stable:** a working site, plugin or strict TypeScript consumer using
  documented inputs can upgrade within 1.x without code changes. Removing
  a path, narrowing accepted inputs, changing a documented default, breaking
  route URLs or changing escaping semantics requires a major release.
  Additive features can ship in minors. Patches can fix behavior that
  contradicts the documented contract. Call out output changes in release notes.
- **Experimental:** public and usable, with changes allowed in minors.
  Label examples and include migration instructions for incompatible changes.
  Pin the minor version when relying on these features.
- **Internal:** no compatibility commitment. Use public entry points instead
  of importing repository files or parsing build state. Remove accidental
  exports or mark them internal before freezing the declarations.

Deprecate stable features in the guide, release notes and TypeScript declarations
where applicable. Include the replacement and a before/after example. Keep the
old form throughout the current major. It may be removed in the next major
without a minimum time or minor-release count. For urgent security fixes, publish an advisory with
the affected versions and migration steps alongside the fix.

Both npm packages are ESM. Gustwind targets `^24.15.0 || >=26.0.0` to
match `cssnano@10.2.0` on strict installs. HTMLisp declares `>=24`.
The quality gate uses 24.24.0. Test maintained Node 24 and 26 LTS lines
on Linux, macOS and Windows, plus their minimum supported patches on Linux. Document
any platform exclusions before 1.0. Raising a supported runtime minimum is
a breaking change. Standalone HTMLisp has its own version and support policy.

## Command line

**Stable** command names, aliases and options:

- `-b` / `--build`, `-d` / `--develop`, `-s` / `--serve`, `-V` / `--validate`
  (standalone or after a build), `-h` / `--help`, `-v` / `--version`.
- `-P` / `--plugins` (`plugins.json`), `-i` / `--input` and `-o` / `--output`
  (`./build`), `-p` / `--port` (`3000`).
- `--clean` to reset output before building, `--no-incremental` to clear and
  build without caching, `--route-concurrency`, `--progress`.
  Preserve successful versus failed exit status. Progress text, timing,
  scheduling, asset hashes and exact error wording are internal.

**Experimental:** `-B` / `--benchmark`, `--benchmark-output`, `--incremental`
for benchmarks, `--diagnose-routes`, `--diagnostics-top`, `--cache-from`
(directory or URL), `--cache-archive`, `--bundle-plugins`,
`--memoize-data-sources`. The repository's watch and session scripts are
internal tooling; they are outside the installed `gustwind` CLI.

## Imports from `gustwind`

**Stable:**

- `buildNode({ cwd, outputDirectory, pluginDefinitions, validateOutput?,
  clean?, incremental?, routeConcurrency? })` and `BuildNodeResult`. Preserve validation
  results and the meaning of optional `routesBuilt` and `cacheHits` counts.
  Clean and incremental builds should produce equivalent published content
  for deterministic inputs. Hit rates, cache formats and reuse strategies
  can change. See S08–S09 for the required tests.
- `validateHtmlDirectory` takes a directory path and `validateHtmlDocument`
  takes `{ filePath, html }`. Preserve the directory result's `filesValidated` and rejection
  or exception on invalid input.

- Server rendering: `initNodeRender`, both `initRender` overloads, `InitLoadApi`,
  `RenderFn` and its `markup` and `tasks` results.
- Edge deployment:
  `createCloudflareManifestSource`, `generateCloudflareManifest`.
- `gustwind/workers/cloudflare` and its alias `gustwind/cloudflare-worker`:
  `createCloudflareWorker`, `initRender`, `CloudflareAssetFetcher`,
  `CloudflareExecutionContext`, `CloudflareWorker`, `CloudflareWorkerContext`,
  `CloudflareWorkerOptions` including `assetsBinding`, `getRenderContext`,
  `handleTasks`, `initialPlugins`, `onError`, `render`.

**Experimental:**

- `buildNode` options `cacheFrom`, `cacheArchive`, `bundlePlugins`,
  `memoizeDataSources`, `onProgress`, `collectBenchmark`; results `cacheFrom`,
  `benchmark`; types `BuildBenchmark`, `BuildRouteBenchmark`.
- `createBuildCache`, `BuildCacheStorage`, `read`, `write`, `compute`,
  `computeAsync`, `finish`. The serialized snapshot is opaque.

**Internal:** `setupTimingsMs`, `BuildDiagnostics`, `BuildWorkerEvent`,
`BuildWorkerMessageTypes`, `LoadedPlugin`, `Category`, `ParentCategory`,
worker messages, cache files, file indexes and dependency logs. A plugin
can return the documented tasks below without depending on the worker protocol.

## Site and plugin contracts

**Stable** configuration and types from `gustwind`:

- `PluginsDefinition`: `env` substitutions in plugin paths and an ordered
  `plugins` array. `PluginOptions` accepts a `path` or a preloaded `module`
  with `options`. `parallelInit` is experimental.
- `Routes`, `Route`: `layout`, `context`, `meta`, `scripts`, nested `routes`,
  `dataSources`, `expand` (`layout`, `context`, `scripts`, `dataSources`,
  `inheritDataSources`, `matchBy` with `indexer`, `slug`, `name`).
  `parentDataSources` is internal. Keep `DataContext`, `Meta`, `Scripts`,
  `DataSource`, `RouteDataSources`, `DataSources`, `DataSourcesModule`,
  `DataSourcesApi`. Data sources use `init({ load, render, renderRaw, renderSync })`
  and operations with parameters, keyed by name or given as a named list.
- `Plugin`, `PluginParameters`, `PluginApi`, `Mode`: `meta.name`,
  `meta.description`, `meta.dependsOn`, `meta.optionalDependencies`, `init` with `cwd`, `load`,
  `renderComponent`, `renderComponentSync`, `mode`, `outputDirectory`, `options`.
- Hooks: `initPluginContext`, `prepareBuild`, `getAllRoutes`, `matchRoute`,
  `prepareContext`, `beforeEachRender`, `renderLayout`, `renderComponent`,
  `renderComponentSync`, `afterEachRender`, `finishBuild`, `afterWrite` (Node
  builds), `cleanUp`. This list does not specify execution order. S06 must
  define ordering, conflict handling and failure behavior before the freeze.
- `LoadApi`: `dir`, `json`, `module`, `textFile`, `textFileSync`. `Tasks`:
  `writeFile`, `writeTextFile`, `copyFiles`. `MatchRoute` as a callable,
  `Render`, `RenderSync`, `RenderRaw`, `RawHtml`, `Context`, `Props`,
  `Attributes`, `Utilities`, `Utility`, `GlobalUtilities`, `UtilityInitContext`.

- Plugin messaging: `Send`, `SendMessageEvent`, `MessageResult`, `PluginMessages`,
  `sendMessages`, `onMessage`, `onTasksRegistered`
  and documented message names, payloads and replies. See
  [dependency and delivery rules](DEV.md#plugin-dependencies-and-messages).

**Experimental:** `LoadApi.memoize`, `LoadApi.indexFile`,
`MatchRoute.exists`, `assetFingerprint`,
`canReuseBeforeMatch`, `usesExpandedRoutes`, `routeExists`, `routeOutputs`.
The remaining read and worker tasks are internal.

### Packaged plugins and routers

Each path below is relative to `gustwind/` and exports `plugin` and the
TypeScript type `Options`. The label
applies to the import and listed options unless a narrower exception follows.

| Path | 1.x status | Options |
| --- | --- | --- |
| `routers/config-router` | Stable | `dataSourcesPath`, `routesPath`, `emitAllRoutes` (boolean or `"compact"`); experimental `memoizeDataSources`, `reuseBeforeMatch` |
| `plugins/htmlisp-renderer` | Stable | `components` entries with `path` and optional `selection`, `globalUtilitiesPath` |
| `plugins/meta` | Stable | `inputPath`, `meta` |
| `plugins/copy` | Stable | `inputPath`, `outputPath` or `targets` containing an ordered array of these pairs |
| `plugins/script` | Stable | `scripts`, `scriptsPath`, `scriptAssets`; experimental `cacheModules` |
| `plugins/tailwind` | Stable | `cssPath`, `setupPath`, `stableCssPath`; experimental `cacheContent` |
| `plugins/sitemap` | Stable | `routesOnly`, `exclude`, `excludeNoindex` |
| `plugins/pagefind` | Stable | `indexInDev`, `writeUiAssets` |
| `plugins/og` | Stable | `layout`, `output`, `skipExtensions` |
| `plugins/stats` | Stable | None; report text is internal |
| `routers/edge-router`, alias `plugins/edge-router` | Stable | `routes` |
| `plugins/htmlisp-edge-renderer` | Stable | `components`, `componentUtilities`, `globalUtilities` |

The documented edge deployment uses the stable `plugins/script` exports `SCRIPT_ASSETS_MANIFEST_PATH`,
`ScriptEntryAsset` and `ScriptEntryAssets`. Treat `deserializeRoutes` on
`routers/config-router` and `buildSitemapXml` on `plugins/sitemap` as internal
pending a review of external usage.

## HTMLisp

The current `gustwind/htmlisp` and standalone `htmlisp` entry points expose
the same runtime names. This policy applies to the Gustwind exports;
each package enables escaping by default at its own 1.0 candidate. See the
[migration guide](htmlisp/README.md#migrating-to-10) for trusted HTML and
the explicit compatibility override.

- **Stable:** `htmlispToHTML`, `htmlispToHTMLSync`, `raw`, `isRawHtml`,
  `unwrapRawHtml`, plus `gustwind/htmlisp/htmlispToHTMLSync`. Support
  `HtmlispToHTMLParameters` (`htmlInput`, `components`, `context`, `props`,
  `utilities`, `componentUtilities`, `renderOptions`), `HtmlispRenderOptions`
  (`escapeByDefault`), `Attributes`, `Components`, `Context`, `HTMLispComponent`,
  `RawHtml`, `Utilities`. Only pass trusted markup to `raw`.
- **Experimental:** `onComponentRender`, `Element`, `ForeachBinding`,
  `astToHTMLSync`, `parseLatex`, `parseBibtexCollection`, `BibtexCollection`
  and the default expressions `blocks`, `cites`, `doubles`, `el`, `element`,
  `lists`, `refs`, `singles`. This includes the subpaths below `gustwind/htmlisp/`:
  `utilities/astToHTMLSync`, `parsers/latex/parseLatex`,
  `parsers/latex/parseBibtexCollection`, `parsers/latex/defaultExpressions`.
- **Internal:** raw value representation, `_onRenderStart`, `_onRenderEnd`
  and parser implementation details.

## Gaps to close before promising compatibility

1. **S05:** verify the installed packages across the CI matrix. `npm run
   test:installed` checks the runtime export baseline and compiles a strict
   consumer. The two internal router and sitemap helpers exist at runtime
   only. Decide whether to remove them or document and type them.
2. **Plugin authors:** use the [plugin guide](DEV.md#writing-a-plugin)
   and limit returned tasks to the public variants listed above. The current
   `Tasks` declaration still includes internal worker events.
3. **S07–S12:** test HTMLisp behavior, output equivalence and development
   recovery. Label experimental examples and publish the approved contract
   with the guides before the first candidate.
