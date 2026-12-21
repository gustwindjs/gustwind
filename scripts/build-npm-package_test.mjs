import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { releaseInfo } from "./release-info.mjs";
import { publishRelease } from "./publish-release.mjs";

const execFileAsync = promisify(execFile);

const rootDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

test("all local plugins are exposed as package subpath exports", async () => {
  const pluginsDirectory = path.join(rootDirectory, "plugins");
  const pluginEntries = await readdir(pluginsDirectory, { withFileTypes: true });
  const pluginNames = (
    await Promise.all(
      pluginEntries
        .filter((entry) => entry.isDirectory())
        .map(async ({ name }) => {
          const files = await readdir(path.join(pluginsDirectory, name));
          return files.includes("mod.ts") ? name : undefined;
        }),
    )
  )
    .filter(Boolean)
    .sort();

  const buildScript = await readFile(
    path.join(rootDirectory, "scripts", "build-npm-package.mjs"),
    "utf8",
  );

  const exposedPluginNames = [
    ...buildScript.matchAll(/exportPath:\s*"\.\/plugins\/([^"]+)"/g),
  ]
    .map(([, name]) => name)
    .filter((name) => name !== "edge-router")
    .sort();

  const missingPluginNames = pluginNames.filter((name) =>
    !exposedPluginNames.includes(name)
  );

  assert.deepEqual(missingPluginNames, []);
});

test("gustwind package build completes", async () => {
  await execFileAsync(
    process.execPath,
    ["./scripts/build-npm-package.mjs", "gustwind", "0.0.0-test"],
    { cwd: rootDirectory },
  );
});

test("package targets use independent versions, tags and artifact paths", async () => {
  for (const [name, source] of [["gustwind", "package.json"], ["htmlisp", "htmlisp/version.json"]]) {
    const info = await releaseInfo(name);
    assert.equal(info.version, JSON.parse(await readFile(path.join(rootDirectory, source))).version);
    assert.equal(info.tag, `${name}-v${info.version}`);
    assert.equal(info.tarball, `.release/${info.version}/${name}-${info.version}.tgz`);
  }
  assert.equal((await releaseInfo("gustwind", "1.0.0-rc.1")).distTag, "next");
  await assert.rejects(releaseInfo("unknown"));
  await assert.rejects(releaseInfo("htmlisp", "../bad"));
});

test("release dispatch is opt-in, idempotent and can resume after npm publication", async () => {
  const info = await releaseInfo("htmlisp", "0.101.0");
  // Use a local fixture for the bytes and simulate all commands and remote responses.
  info.tarball = path.join(rootDirectory, "package.json");
  const bytes = await readFile(info.tarball);
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const env = {
    CONFIRM: "htmlisp@0.101.0", GITHUB_REF: "refs/heads/main", GITHUB_SHA: "abc",
    GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "test/repo",
  };
  const calls = [];
  function run(command, args) {
    if (command === "tar") return JSON.stringify(info);
    if (command === "git") return "";
    calls.push([command, ...args]);
  }
  const missing = () => new Response(null, { status: 404 });
  const onNpm = (url) => url.includes("registry.npmjs.org")
    ? Response.json({ dist: { integrity } }) : missing();
  await publishRelease(info, {}, run, missing);
  assert.equal(calls.pop().at(-1), "--dry-run");
  await publishRelease(info, {}, run, onNpm);
  await assert.rejects(publishRelease(info, { ...env, CONFIRM: "gustwind@0.101.0" }, run, missing));
  await assert.rejects(publishRelease(info, { ...env, GITHUB_REF: "refs/heads/dev" }, run, missing));
  await assert.rejects(publishRelease(info, env, run, () => new Response(null, { status: 503 })));
  await assert.rejects(publishRelease(info, env, run, () => Response.json({ dist: { integrity: "bad" } })));
  assert.deepEqual(calls, []);
  await publishRelease(info, env, run, missing);
  assert.equal(calls[0].at(-1), "--provenance");
  assert.deepEqual(calls[1].slice(0, 4), ["gh", "release", "create", info.tag]);
  calls.length = 0;
  await publishRelease(info, env, run, onNpm);
  assert.deepEqual(calls.map(([cmd]) => cmd), ["gh"]);
  calls.length = 0;
  const released = (assets) => (url) => url.includes("api.github.com")
    ? Response.json({ assets }) : onNpm(url);
  await publishRelease(info, env, run, released([]));
  assert.equal(calls.pop()[2], "upload");
  await publishRelease(info, env, run, released([{ name: "package.json", digest }]));
  assert.deepEqual(calls, []);
});
