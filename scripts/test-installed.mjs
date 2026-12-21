import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import baseline from "./package-exports.json" with { type: "json" };
import { releaseInfo } from "./release-info.mjs";

const root = path.resolve(import.meta.dirname, "..");
const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-consumer-"));
const npm = process.env.npm_execpath;
assert.ok(npm, "Use npm run test:installed");
function node(args, directory = cwd) {
  return execFileSync(process.execPath, args, {
    cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
}

try {
  const archives = [];
  const override = process.argv.includes("--candidate") ? "1.0.0-rc.1" : undefined;
  const packages = await Promise.all(["gustwind", "htmlisp"].map((name) => releaseInfo(name, override)));
  for (const { name, directory, version } of packages) {
    node(["scripts/build-npm-package.mjs", name, version], root);
    const [packed] = JSON.parse(node([npm, "pack", "--json", "--pack-destination", cwd],
      path.join(root, directory)));
    archives.push(`./${packed.filename}`);
  }
  await writeFile(path.join(cwd, "package.json"), '{"private":true,"type":"module"}');
  // Install standalone first: Gustwind's dependency tree could mask missing
  // runtime dependencies in the smaller tarball.
  const install = [npm, "install", "--engine-strict", "--no-audit", "--no-fund", "--prefer-offline"];
  node([...install, archives[1]]);
  await copyFile(new URL("./standalone-htmlisp.mjs", import.meta.url), path.join(cwd, "standalone-htmlisp.mjs"));
  console.log(node(["standalone-htmlisp.mjs", packages[1].version]).trim());
  node([...install, archives[0]]);
  const paths = [];
  for (const { name, version } of packages) {
    const pkg = JSON.parse(await readFile(path.join(cwd, "node_modules", name, "package.json")));
    assert.equal(pkg.version, version);
    paths.push(...Object.keys(pkg.exports).map((key) => name + key.slice(1)));
  }
  assert.deepEqual(paths.sort(), Object.keys(baseline).sort());
  const checks = paths.map((key) => {
    const exports = baseline[key].split(" ");
    const options = exports.includes("plugin")
      ? `type Options = import("${key}").Options;
         const check = (options: Options): Parameters<typeof api.plugin.init>[0]["options"] => options;`
      : "";
    return `{
      const api = await import("${key}");
      ${options}
      if (Object.keys(api).join(" ") !== "${exports.join(" ")}") throw Error("${key} exports");
      void [${exports.map((name) => `api.${name}`).join(", ")}];
    }`;
  });
  const fixture = await readFile(new URL("./installed-consumer.mts", import.meta.url), "utf8");
  await writeFile(path.join(cwd, "consumer.mts"), [fixture, ...checks].join("\n"));
  node([path.join(root, "node_modules/@typescript/native/bin/tsc"), "--strict",
    "--module", "NodeNext", "--target", "ES2024", "--noEmit", "consumer.mts"]);
  node(["consumer.mts"]);
  await copyFile(new URL("./htmlisp-conformance.mjs", import.meta.url), path.join(cwd, "htmlisp-conformance.mjs"));
  console.log(node(["htmlisp-conformance.mjs", ...packages.map(({ version }) => version)]).trim());
  assert.match(await readFile(path.join(cwd, "dist/index.html"), "utf8"), /Installed site/);
  const version = node([npm, "exec", "--offline", "--", "gustwind", "--version"]);
  assert.ok(version.includes(`gustwind@${packages[0].version}`), version);
  const example = path.join(cwd, "first-site");
  await cp(path.join(root, "examples/first-site"), example, {
    recursive: true, filter: (file) => !["node_modules", ".gustwind", "build"].includes(path.basename(file)),
  });
  const output = (file) => readFile(path.join(example, "build", file));
  for (const mode of ["minimal", "markdown", "production"]) {
    node(["build.mjs", mode], example);
    assert.match(String(await output("index.html")), mode === "minimal" ? /Hello, Gustwind!/ : /<strong>Gustwind<\/strong>/);
  }
  assert.match(String(await output("index.html")), /id="search"/);
  for (const file of ["assets/site.css", "assets/search.js", "og.png", "sitemap.xml",
    "pagefind/pagefind.js", "pagefind/pagefind-ui.js", "pagefind/pagefind-ui.css"]) {
    assert.ok((await output(file)).length, file);
  }
  console.log(`Verified ${paths.length} installed entry points, strict types, CLI, build, SSR and worker.`);
} finally {
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
}
