// Keep this synchronous for data sources. Node and esbuild both defer the
// renderer dependency graph until a caller actually requests sync rendering.
module.exports = (options) =>
  require("../../htmlisp/htmlispToHTMLSync.ts").htmlispToHTMLSync(options);
