import {
  buildNode, initNodeRender, createCloudflareManifestSource, generateCloudflareManifest,
  type Plugin, type PluginOptions,
} from "gustwind";
import { plugin as router } from "gustwind/routers/edge-router";
import { createCloudflareWorker, initRender } from "gustwind/workers/cloudflare";
import { htmlispToHTMLSync } from "htmlisp";

const options = { routes: { "/": { layout: "Home" } } };
const renderer: Plugin = {
  meta: { name: "site", description: "External renderer" },
  init() {
    return { renderLayout: () => "<html><body>Installed site</body></html>" };
  },
};
const pluginDefinitions: PluginOptions[] = [
  { module: router, options },
  { module: renderer, options: {} },
];
const fromPath: PluginOptions = { path: "./site.js", options: {} };
// @ts-expect-error A plugin has exactly one source.
const ambiguous: PluginOptions = { ...fromPath, module: renderer };
const cwd = ".";
await buildNode({
  cwd, outputDirectory: "dist", pluginDefinitions, incremental: false,
  memoizeDataSources: true, onProgress(event) { event.url.toUpperCase(); },
});
const initialPlugins: [Plugin, Record<string, unknown>][] = [[router, options], [renderer, {}]];
const render = await initNodeRender({ cwd, initialPlugins });
const { markup } = await render("/", {});
if (!markup.includes("Installed site")) throw Error("SSR failed");
const worker = createCloudflareWorker({ render: await initRender(initialPlugins) });
const response = await worker.fetch(new Request("https://example.org/"), {}, { waitUntil() {} });
if (!response.ok || await response.text() !== markup) throw Error("Worker render failed");
const input = { cwd, options: { components: [] } };
if (await createCloudflareManifestSource(input) !== await generateCloudflareManifest(input)) {
  throw Error("Manifest generation failed");
}
if (!htmlispToHTMLSync({ htmlInput: "<p>Example</p>" }).includes("Example")) {
  throw Error("Standalone HTMLisp failed");
}
