# Gustwind for Node.js

Gustwind supports static builds, server rendering and edge deployment.
See the [1.0 migration guide](https://github.com/gustwindjs/gustwind/blob/main/MIGRATIONS.md)
before upgrading from 0.x.

The Node path now includes:

- a render entrypoint
- a static build entrypoint
- a Node CLI for build, develop, and serve workflows
- a Vite-backed Node development server
- a Node static server for built output directories

The Node development path intentionally favors a simpler Vite full-reload workflow over preserving the older custom watcher and websocket stack.

## Install

For strict npm installs, use Node.js 24.15+ on the 24.x line or Node.js 26+.
See the [1.x compatibility policy](https://github.com/gustwindjs/gustwind/blob/main/PUBLIC_API.md)
for the status of each entry point.

```bash
npm install gustwind
```

### Upgrading from 1.0

Gustwind 1.1 includes the HTMLisp rendering optimizations, bounded parser
caches and component error traces. Escaping stays enabled by default.
No separate `htmlisp` installation is required. The experimental `compile`
export from `gustwind/htmlisp` validates complete templates and returns
`render` and `renderSync`. Literal entity decoding is opt-in. See the
[HTMLisp guide](https://github.com/gustwindjs/gustwind/blob/gustwind-v1.1.0/htmlisp/README.md#repeated-rendering)
for examples, dynamic name restrictions and nesting limits.

Follow the [first site walkthrough](https://github.com/gustwindjs/gustwind/tree/main/examples/first-site)
to build a page, render Markdown and preview a production site with search.

## Use

Run the packaged CLI:

```bash
npx gustwind --help
```

Consume the Node API:

```js
import { buildNode, initNodeRender, validateHtmlDirectory } from "gustwind";
```

Consume packaged plugins:

```js
import { plugin as htmlispRendererPlugin } from "gustwind/plugins/htmlisp-renderer";
import { plugin as scriptPlugin } from "gustwind/plugins/script";
import { plugin as tailwindPlugin } from "gustwind/plugins/tailwind";
```

Consume the packaged routers:

```js
import { plugin as configRouterPlugin } from "gustwind/routers/config-router";
import { plugin as edgeRouterPlugin } from "gustwind/routers/edge-router";
```

Consume lower-level htmlisp helpers:

```js
import {
  astToHTMLSync,
  blocks,
  cites,
  doubles,
  el,
  htmlispToHTMLSync,
  isRawHtml,
  lists,
  parseBibtexCollection,
  parseLatex,
  refs,
  singles,
  unwrapRawHtml,
} from "gustwind/htmlisp";
```

They are also available as narrower subpath exports such as
`gustwind/htmlisp/parsers/latex/parseLatex`.

Component utilities receive the evaluated expression parameters. If a utility is
called with a component props object, foreach input is exposed through
`props.value`; utilities that support migrated Deno projects can accept either a
raw string or `{ value: string }`.

HTMLisp string components receive rendered children as trusted HTML wrappers.
Starting with Gustwind 1.0 candidates, HTMLisp escapes ordinary strings by
default. Use `raw` from `gustwind/htmlisp` for trusted HTML, including sanitized
Markdown output. Construct wrappers with `raw` after validating any serialized
input; JSON round trips discard their trusted status.
Utilities that need text or markup can use `unwrapRawHtml` to accept both raw
wrappers and plain values:

```js
import { unwrapRawHtml } from "gustwind/htmlisp";

processMarkdown: async (input) => markdown(unwrapRawHtml(input));
```

Projects migrating from the old Deno Twind plugin should use the packaged
Tailwind plugin:

```js
import { plugin as tailwindPlugin } from "gustwind/plugins/tailwind";
```

The Tailwind plugin expects a CSS entry file and a Tailwind setup module.

Deploy to Cloudflare Workers with the packaged adapter:

```js
import { createCloudflareWorker } from "gustwind/workers/cloudflare";
import { plugin as metaPlugin } from "gustwind/plugins/meta";
import { plugin as scriptPlugin } from "gustwind/plugins/script";
import { plugin as edgeRendererPlugin } from "gustwind/plugins/htmlisp-edge-renderer";
import { plugin as edgeRouterPlugin } from "gustwind/routers/edge-router";
import scriptAssets from "./build/.gustwind/script-assets.json" with { type: "json" };

export default createCloudflareWorker({
  initialPlugins: [
    [edgeRouterPlugin, { routes: { "/": { layout: "Home" } } }],
    [metaPlugin, { meta: { title: "Home" } }],
    [scriptPlugin, { scriptAssets }],
    [edgeRendererPlugin, {
      components: { Home: "<html><body><h1 &children=\"meta.title\"></h1></body></html>" },
      componentUtilities: {},
      globalUtilities: { init: () => ({}) },
    }],
  ],
});
```
