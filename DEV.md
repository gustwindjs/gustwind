# Development

See the [1.0 stabilization checklist](STABILIZATION.md) for open issues,
decisions and acceptance criteria.

Use the Node CLI and `npm` scripts for the main site lifecycle commands.

To test the CLI locally, use `node ./gustwind-node/cli.ts` with the appropriate flags, or the matching `npm` scripts such as `npm run build`, `npm run build:release`, `npm run dev`, and `npm run serve`.

Generated HTML validation is available through `gustwind-node --validate --input ./build`, and `gustwind-node --build --validate` validates build output directly. The project-level shortcuts are `npm run validate:html` and `npm run build:node:check`.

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

## Publishing to npm

`package.json` is now the release source of truth for both the local CLI version and the published `gustwind`/`htmlisp` package version.

### Automated release from `main`

When `.github/workflows/release.yml` runs on a push to `main`, it will:

1. Read the version from `package.json`
2. Skip the run if `gustwind@<version>`, `htmlisp@<version>`, and GitHub release `v<version>` already exist
3. Run `npm run quality:gate`
4. Build release tarballs through `npm run release:local -- <VERSION>`
5. Publish any missing npm packages
6. Create GitHub release `v<VERSION>` and attach both tarballs

The intended flow is therefore:

1. Update `package.json` with the next release version in the PR that should ship
2. Merge that PR to `main`
3. Let the release workflow publish the version once

One-time setup required on npm/GitHub:

1. Configure npm trusted publishing for `gustwind` and `htmlisp` to trust this repository workflow
2. If you want a fallback path, add repository secret `NPM_TOKEN`; the workflow will use it if present

### Manual release

1. `npm run build:npm:gustwind -- <VERSION>` where `VERSION` is `0.1.0` for example
2. `cd gustwind-node/npm`
3. `npm publish`. You may need to pass `--otp` here as well (preferred for security)

For a local release build that prepares all artifacts at once, run:

1. `npm run release:local -- <VERSION>` or `npm run release:local` to use the version from `package.json`
2. Inspect the site build at `./build`
3. Inspect the package directories at `./gustwind-node/npm` and `./htmlisp/npm`
4. Inspect the packed tarballs at `./.release/<VERSION>/`
