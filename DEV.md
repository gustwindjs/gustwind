# Development

See the [1.0 stabilization checklist](STABILIZATION.md) for open issues,
decisions and acceptance criteria.

Use the Node CLI and `npm` scripts for the main site lifecycle commands.

To test the CLI locally, use `node ./gustwind-node/cli.ts` with the appropriate flags, or the matching `npm` scripts such as `npm run build`, `npm run build:release`, `npm run dev`, and `npm run serve`.

Generated HTML validation is available through `gustwind-node --validate --input ./build`, and `gustwind-node --build --validate` validates build output directly. The project-level shortcuts are `npm run validate:html` and `npm run build:node:check`.

## Performance regression budgets

CI runs `npm run benchmark:scenarios` for deterministic work counts: routes
rebuilt and reused, collection parses, HTTP requests and restoration choices.
Run `npm run benchmark:budgets` on an idle machine to compare five-run medians
with [the reference measurements](scripts/benchmark-baseline.json). It runs
all scenarios and builds the documentation site with `plugins.release.json`
in five fresh copies of the tracked working files. The copies share installed
dependencies but start without private asset caches. Each cold run must rebuild
every route; its warm run must reuse every route.

Wall time includes starting Node. Peak RSS is the CLI process's high-water
mark in decimal MB. HTTP bytes count the 1,000-page manifest and compressed
archive bodies, excluding headers. The limit adds twice the observed gap from
median to maximum, with minimum allowances of 15% for time, 10% for memory
and 2% for transfer size. The comparison is advisory when the OS, architecture,
CPU model or Node version differs. Investigate regressions before running
`npm run benchmark:budgets -- --calibrate` to replace the baseline; review
the recorded minimum, median, maximum and limit in the change.

## Comparing clean and incremental builds

`node --test gustwind-node/equivalence_test.ts` runs in the quality gate with
seed 182. Set `GUSTWIND_TEST_SEED` to another integer to shuffle the edits.
Failures include the seed, edit history and first missing or differing file.
Each step builds the same sources in two directories: one keeps incremental
state and the other starts fresh with `--no-incremental`. The warm build must
reuse every page, and every edit must change the clean reference output.

The comparison includes every published file, including search fragments,
client bundles, CSS, PNGs, route data and the script asset manifest. Exclude
only `.gustwind/build-cache.json` and `.gustwind/build-cache.tar.br`. In HTML,
remove the variable `<meta property="built" content="…">` tag before comparing.
Do not normalize other timestamps, hashes or generated asset names.

## Incremental transforms outside the route builder

Import `createBuildCache` from `gustwind` for transforms with
JSON-safe results. Pass a trusted storage adapter with async `read()` returning
the previous snapshot string or `undefined`, and `write(snapshot)` replacing it
atomically. The adapter owns integrity checks, size limits and error handling.
Use a distinct storage key for each result type and format version.

```ts
const cache = await createBuildCache<string>(storage);
for (const page of pages) {
  page.html = cache.compute([rendererVersion, page.source], () => render(page.source));
}
const { hits, misses } = await cache.finish();
```

Use `await cache.computeAsync(inputs, async () => ...)` for asynchronous work.
Include every dependency in the ordered string inputs or storage key.
Call `finish()` once after all transforms succeed. It drops unused entries and
skips writing an unchanged snapshot. Concurrent builds may replace one another's
snapshots; a missing fingerprint simply recomputes the value.

## Markdown transforms

The default site Markdown transform uses `satteri` through `site/transforms/markdownSatteri.ts` for build-time use only. It depends on Satteri's native/WASI packaging, so do not use it in Cloudflare Worker request-time rendering unless that package gains a Worker-compatible runtime path. The previous `marked` transform remains available at `site/transforms/markdown.ts` for runtime-safe fallback work.

Benchmark both transforms against the repository Markdown corpus with `npm run benchmark:markdown`. The benchmark warms each transform once, then renders the same Markdown files repeatedly and prints JSON timing data.

## Downstream feedback addressed

Downstream porting notes addressed from `jsterlibs/website-v2` branch `refactor/port-to-gustwind-node`:

- Code block language warnings: unlabelled or unknown Markdown code blocks fall back to `plaintext`; this avoids `Missing language` warnings during `npm run build`.
- Raw HTML handling: `render(raw(html))` now treats the trusted HTML as opaque instead of reparsing it as HTMLisp.
- Build concurrency: `--route-concurrency` is applied to route expansion and route data source resolution, not only page rendering.
- Config router migration ergonomics: array-shaped route `dataSources` remain supported, and missing `matchBy.name` falls back to the indexer operation name.
- Markdown/content rendering: data sources can pass trusted rendered HTML through `renderRaw`/`raw` and render it without downstream escaping workarounds.

Source: https://github.com/jsterlibs/website-v2/tree/refactor/port-to-gustwind-node

## Testing Netlify edge functions

Make sure you have a recent version of Node installed and then run `npm install netlify-cli -g`. After that the development environment is available through `netlify dev`. Note that it depends on a static build so run `npm run build` first to generate one. Use `npm run build:release` if you need Pagefind search assets in that build.

There's [a good overview of Netlify edge functions](https://docs.netlify.com/edge-functions/overview/) and [Netlify serverless functions](https://docs.netlify.com/functions/overview/). Also [the tutorial on how to generate OG images on the fly is handy](https://www.netlify.com/blog/dynamically-generate-open-graph-image-variants/).

## Writing a plugin

Import `Plugin` from `gustwind`. Export the plugin as `plugin` from your module
and configure its path in `plugins.json`, or pass `{ module: plugin, options: {} }`
in `buildNode`'s `pluginDefinitions`. For built-ins, use the `Options` type
from the plugin's own import path, e.g. `import type { Options } from
"gustwind/plugins/copy"` and check the options object with `satisfies Options`.

This example adds a typed title lookup. Use a namespaced message name so the
application and its plugins can share the declaration without collisions.

```ts
import type { MessageResult, Plugin } from "gustwind";

declare module "gustwind" {
  interface PluginMessages {
    "site:title": { payload: { url: string }; result: string };
  }
}

export const plugin: Plugin = {
  meta: { name: "titles", description: "Page titles" },
  init() {
    return {
      onMessage({ message }) {
        if (message.type !== "site:title") return;
        const result: MessageResult<"site:title"> =
          message.payload.url === "/" ? "Installed site" : "";
        return { result };
      },
    };
  },
};
```

In another plugin declare `dependsOn: ["titles"]`. Inside `renderLayout`
use `const title = await send("titles", { type: "site:title", payload: { url } })`.
The result is `string | undefined` because a handler may decline to answer.
Sending the same message to `"*"` returns `string[]`. Use `MessageResult`
to check handler results: TypeScript infers the caller's reply from the
message declaration, but the dispatcher does not validate replies at runtime.
Broadcast handlers can also return `send: [...]` for one additional round of
notifications. The dispatcher waits for those handlers and ignores their
returned messages and results. Await explicit `send` calls to propagate errors.

The [installed consumer](scripts/installed-consumer.mts) exercises this pattern
in a static build, server render and worker request using only npm imports.

### Task ordering

For static builds, `sendMessages` runs once in configuration order. Its returned
tasks run before `prepareBuild` tasks, then router discovery tasks. These
queues execute after discovery, so a discovery hook cannot read a file that a
preparation task has yet to write. `beforeEachRender` collects per-route tasks
in configuration order. Routes can execute concurrently; avoid writing the
same file from different routes. `finishBuild` runs after routes. `afterWrite`
runs after finish tasks and copied-file cleanup. For `prepareBuild`, `finishBuild`
and `afterWrite`, batches follow dependency layers and then configuration order
within each layer, regardless of which promise settles first. Each task array
keeps its own order. SSR returns startup tasks followed by per-route tasks to
the caller for execution.

## Plugin dependencies and messages

Give each plugin a unique `meta.name`. Declare dependencies by that name:

```ts
const meta = {
  name: "site-index",
  description: "Index pages using site metadata",
  dependsOn: ["gustwind-meta-plugin"],
  optionalDependencies: ["gustwind-tailwind-plugin"],
};
```

Missing `dependsOn` entries, duplicate names and cycles stop startup before
`init` runs. Plugin modules are loaded first, so keep module evaluation free
of side effects. An absent optional dependency is ignored. When present it
participates in ordering and cycle detection just like a required dependency.

Serial initialization follows configuration order. Put prerequisites before
their consumers across serial boundaries. Within each consecutive group of
`parallelInit` plugins, and for the initial plugins passed to `initRender`
or `initNodeRender`, a plugin waits for its dependencies to finish initializing.
`prepareBuild`, `finishBuild` and `afterWrite` run in dependency layers, even
when an intermediate plugin has no hook for that phase.

`await send(name, message)` returns one handler's `result`. A targeted
`{ type: "ping", payload: undefined }` checks presence without calling the
handler. Other messages reject for a missing recipient or missing handler.
Use `await send("*", message)` to notify handlers concurrently. Replies are
in configuration order. Only `undefined` is omitted; `false`, `0`, `""`,
`null` and array replies each occupy one slot. A handler failure rejects the
broadcast; other handlers already running may still finish.

**Migration:** move nonessential dependencies from `dependsOn` to
`optionalDependencies` and guard optional sends with `ping`. Rename duplicate
plugins and update references. Broadcast consumers that relied on flattened
arrays should flatten their own results explicitly.

### Routes, rendering and cleanup

Each URL has one owner. During discovery `docs`, `/docs` and `/docs/` count
as the same route. A second declaration fails with the URL and provider names.
For dynamic matching, each router gets a chance to match the request. Return
`undefined` for URLs outside your router; two matches are an error.

Each of `renderLayout`, `renderComponent` and `renderComponentSync` can have
one provider. Different plugins can own different hooks. To transform existing
markup, use `afterEachRender` instead of registering another layout renderer.

After a build, including a failed build, Gustwind awaits each initialized
plugin's `cleanUp({ routes, pluginContext })` once, with dependents before
their dependencies. `routes` is empty if discovery failed. Failed startup
also releases initialized plugins in development and SSR. A plugin that
throws before its own initialization finishes must release its partial
resources itself. A request failure does not dispose a shared live runtime.

Cleanup continues if a hook fails. Without a prior failure, cleanup errors
reject the operation as an `AggregateError`. During recovery, Gustwind logs
the cleanup errors separately and rethrows the original failure.

## Installed package checks

Run `npm run test:installed` after changing package metadata, exports or
declarations. It builds and packs both packages, installs them into a temporary
directory outside the checkout with strict engine checks, compiles a strict
TypeScript consumer and exercises the installed CLI, build, SSR and worker.
It needs npm registry access or a populated cache. Run it separately from
`npm run quality:gate` because both rebuild the package directories.

Review changes to `scripts/package-exports.json` against [the 1.x policy](PUBLIC_API.md).
The baseline checks exact runtime names. `scripts/installed-consumer.mts`
checks representative signatures; add a usage example when extending the API.

## Publishing to npm

Gustwind and standalone HTMLisp ship independently. For Gustwind, bump the
root `package.json` and `package-lock.json`. For HTMLisp, edit
`htmlisp/version.json`. Gustwind bundles its own HTMLisp exports, so changes
to those exports may warrant a separate Gustwind release.

### Tags and release notes

Keep all historical `v*` tags, including `v1.0.0` at `f58d5c0e`. New tags
include the package name. For example, the first Gustwind 1.0 candidate is
`gustwind-v1.0.0-rc.1` on npm's `next` channel. Increment the candidate number
for each subsequent build. The stable tag is `gustwind-v1.0.0` on `latest`.
HTMLisp follows the same convention independently, starting with `htmlisp-v`.
Check each exact version against npm before bumping it; a Git tag alone
does not establish npm availability.

Use a full checkout with tags for release dry runs. The script prints the
commit range and passes the start tag to GitHub. It follows the first-parent
history of the release commit, ignoring the current tag on retries. Candidates
compare with the preceding release of the same package, including prereleases.
Stable releases compare with the preceding stable release, covering the whole
candidate cycle. Review the resulting notes for unrelated commits in the range.

For the first independent release of each package, the historical baselines are
`v0.182.0` for Gustwind and `v0.141.0` for HTMLisp. The latter is the
repository tag at `1bd50abc`, the `gitHead` recorded by npm for `htmlisp@0.100.0`.

### Prepare and review

1. Configure an npm trusted publisher **for each package** pointing to
   `gustwindjs/gustwind`, GitHub Actions workflow `release.yml`. The workflow
   requests an OIDC token and runs `npm publish --provenance`. It needs no
   stored npm token. Use a GitHub-hosted runner and npm 11.5.1 or later.
2. Run `npm run release:local -- gustwind` or `npm run release:local -- htmlisp`.
   Only the selected tarball is written to `.release/<version>/`. The default
   is Gustwind. An optional trailing version overrides the local build only.
3. Use `node scripts/publish-release.mjs gustwind` or the HTMLisp equivalent
   with `CONFIRM` unset. This checks package identity and npm state. It runs
   `npm publish --dry-run` for unpublished versions. Existing versions are
   compared by SHA-512; differing bytes block publication.

### Publish from GitHub

1. Merge the reviewed bump and wait for CI. Pushes do not publish packages.
2. In Actions → Release → Run workflow, choose `main` and the package.
   Leave **confirm** blank for a dry run. Verify the commit, version and digest.
3. Dispatch again on the same commit, entering the exact `package@version`
   in **confirm**. Prereleases use `next`; stable releases use `latest`.
   GitHub releases use `gustwind-v<version>` or `htmlisp-v<version>` and
   attach one tarball. Review generated notes for unrelated package changes.
4. Verify the npm package page links to the expected provenance and commit.
   Compare `npm view <package>@<version> dist.integrity` with the dry run,
   check `npm dist-tag ls <package>` and download the GitHub asset.

### Recovery

If publication was accepted but the registry has not updated, wait for the
exact version to appear. Rerun the same GitHub job at the original commit.
Matching npm bytes skip publication; missing GitHub releases or attachments
can then be created. A conflicting tag, tarball or asset stops the run.
Investigate differences before retrying. Never move an existing release tag.

For a bad published version, restore the previous healthy dist-tag with
`npm dist-tag add <package>@<good-version> latest` (or `next`), deprecate
the affected version with a migration message and publish a corrected version.
Record the problem and fix in the release notes.
