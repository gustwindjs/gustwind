import { fileURLToPath } from "node:url";
import { buildNode } from "gustwind";

const mode = process.argv[2];
const production = mode === "production";
const minimal = mode === "minimal";
const use = (name, options) => ({
  path: fileURLToPath(import.meta.resolve(`gustwind/${name}`)), options,
});
const pluginDefinitions = [
  use("routers/config-router", {
    routesPath: minimal ? "minimal.json" : production ? "production.json" : "routes.json",
    dataSourcesPath: minimal ? "" : "sources.mjs",
    emitAllRoutes: false,
  }),
  use("plugins/meta", { meta: { url: "https://example.org" } }),
  use("plugins/htmlisp-renderer", {
    components: [{ path: "components" }], globalUtilitiesPath: "utilities.mjs",
  }),
  use("plugins/copy", { inputPath: "assets", outputPath: "assets" }),
];
if (production) {
  pluginDefinitions.push(
    use("plugins/pagefind", { writeUiAssets: true }),
    use("plugins/sitemap", { routesOnly: true }),
    use("plugins/og", { layout: "og.html" }),
  );
}
await buildNode({
  cwd: process.cwd(), outputDirectory: "build", validateOutput: true, pluginDefinitions,
});
