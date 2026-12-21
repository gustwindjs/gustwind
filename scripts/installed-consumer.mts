import {
  buildNode, initNodeRender, createCloudflareManifestSource, generateCloudflareManifest,
  type MessageResult, type Plugin, type PluginOptions, type Tasks,
} from "gustwind";
import { plugin as router, type Options as RouterOptions } from "gustwind/routers/edge-router";
import { createCloudflareWorker, initRender } from "gustwind/workers/cloudflare";
import { compile, htmlispToHTMLSync } from "htmlisp";
import { compile as compileBundled } from "gustwind/htmlisp";

for (const prepare of [compile, compileBundled]) {
  const template = prepare('<b &children="name" />');
  const value: string = template.renderSync({ context: { name: "test" } });
  const rendered: Promise<string> = template.render({ context: { name: "test" } });
  if (value !== await rendered) throw new Error("Compiled renderer mismatch");
}

declare module "gustwind" {
  interface PluginMessages {
    "site:title": { payload: { url: string }; result: string };
  }
}

const options = { routes: { "/": { layout: "Home" } } } satisfies RouterOptions;
const publicTasks: Record<Tasks[number]["type"], boolean> = {
  writeFile: true, writeTextFile: true, copyFiles: true,
};
// @ts-expect-error Worker initialization is not a plugin return task.
const internalTask: Tasks[number]["type"] = "init";
// @ts-expect-error The router requires a route map.
const badOptions: RouterOptions = { routes: false };
const titles: Plugin = {
  meta: { name: "titles", description: "Page titles" },
  init() {
    return {
      onMessage({ message }) {
        if (message.type !== "site:title") return;
        const result: MessageResult<"site:title"> = message.payload.url === "/" ? "Installed site" : "";
        return { result };
      },
    };
  },
};
const renderer: Plugin = {
  meta: { name: "site", description: "External renderer", dependsOn: ["titles"] },
  init() {
    return {
      async renderLayout({ send, url }) {
        const message = { type: "site:title", payload: { url } } as const;
        const present: boolean = await send("titles", { type: "ping", payload: undefined });
        const title: string | undefined = await send("titles", message);
        const replies: string[] = await send("*", message);
        if (false) {
          // @ts-expect-error The custom message requires a string URL.
          await send("titles", { type: "site:title", payload: { url: 1 } });
          // @ts-expect-error Targeted replies are not numbers.
          const invalid: number = await send("titles", message);
          // @ts-expect-error Built-in renderer requests require a component name.
          await send("renderer", { type: "getRenderer", payload: false });
        }
        if (!present || !title || replies[0] !== title) throw Error("Message delivery failed");
        return `<html><body>${title}</body></html>`;
      },
    };
  },
};
const pluginDefinitions: PluginOptions[] = [
  { module: router, options },
  { module: titles, options: {} },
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
const initialPlugins: [Plugin, Record<string, unknown>][] = [[router, options], [titles, {}], [renderer, {}]];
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
