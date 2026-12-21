import * as path from "node:path";
import assert from "node:assert/strict";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { buildClientAssets } from "./vite.ts";
import { writePersistentAssets, restorePersistentAssets, readAssetManifest } from "./persistentAssetCache.ts";

test("concurrent asset publishers leave a complete cache and preserve a valid winner", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-publish-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const files = Array.from({ length: 20 }, (_, i) => `chunk-${i}.js`);
  const data = Buffer.alloc(65536, 42);
  await Promise.all(files.map((name) => writeFile(path.join(cwd, name), data)));
  const publish = () => writePersistentAssets(cwd, "vite", "shared", cwd, files);
  const load = () => readAssetManifest(cwd, "vite", "shared", files[0]);
  await Promise.all([publish(), publish(), publish()]);
  const winner = await load();
  assert.ok(winner);
  await publish();
  assert.deepEqual((await load())?.integrity, winner.integrity);
  const output = path.join(cwd, "dist");
  assert.ok(await restorePersistentAssets(cwd, "vite", "shared", output, files, winner.integrity));
  for (const name of files) assert.deepEqual(await readFile(path.join(output, name)), data);
});

test("buildClientAssets emits a Vite manifest and hashed browser entry", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-vite-build-"));

  try {
    await mkdir(path.join(cwd, "client"), { recursive: true });
    await writeFile(
      path.join(cwd, "client", "hello.ts"),
      `
const root = document.createElement("div");
root.textContent = "hello";
document.body.append(root);
`.trimStart(),
    );

    const outputDirectory = path.join(cwd, "dist");
    const result = await buildClientAssets({
      cwd,
      entries: {
        hello: "./client/hello.ts",
      },
      minify: false,
      outputDirectory,
    });

    assert.equal(Object.keys(result.entryFiles).length, 1);
    assert.match(result.entryFiles.hello, /^\/assets\/hello-[\w-]+\.js$/);
    await access(path.join(outputDirectory, result.entryFiles.hello.slice(1)));
    await access(path.join(outputDirectory, ".vite", "manifest.json"));

    const manifest = JSON.parse(
      await readFile(
        path.join(outputDirectory, ".vite", "manifest.json"),
        "utf8",
      ),
    ) as Record<string, { file: string; isEntry?: boolean }>;

    assert.deepEqual(result.manifest, manifest);
    const entryChunk = Object.values(manifest).find(({ isEntry }) => isEntry);

    assert.ok(entryChunk);
    assert.equal(entryChunk.isEntry, true);
    assert.equal(result.entryFiles.hello, `/${entryChunk.file}`);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("buildClientAssets reuses a persistent cache across cold runs", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-vite-cache-"));

  try {
    await mkdir(path.join(cwd, "client"), { recursive: true });
    await writeFile(
      path.join(cwd, "client", "hello.ts"),
      `
const root = document.createElement("div");
root.textContent = "hello";
document.body.append(root);
`.trimStart(),
    );

    const firstOutputDirectory = path.join(cwd, "dist-a");
    const secondOutputDirectory = path.join(cwd, "dist-b");
    const persistentCache = {
      key: "test-cache-key",
      namespace: "vite-test",
    };

    const firstResult = await buildClientAssets({
      cwd,
      entries: {
        hello: "./client/hello.ts",
      },
      minify: false,
      outputDirectory: firstOutputDirectory,
      persistentCache,
    });
    const secondResult = await buildClientAssets({
      cwd,
      entries: {
        hello: "./client/hello.ts",
      },
      minify: false,
      outputDirectory: secondOutputDirectory,
      persistentCache,
    });

    assert.equal(firstResult.cacheHit, false);
    assert.equal(secondResult.cacheHit, true);
    assert.equal(firstResult.entryFiles.hello, secondResult.entryFiles.hello);
    await access(path.join(secondOutputDirectory, secondResult.entryFiles.hello.slice(1)));
    await access(path.join(secondOutputDirectory, ".vite", "manifest.json"));
    const cached = path.join(cwd, ".gustwind/persistent-assets/vite-test/test-cache-key");
    const name = firstResult.entryFiles.hello.slice(1);
    const original = await readFile(path.join(firstOutputDirectory, name));
    const rebuild = () => buildClientAssets({
      cwd, entries: { hello: "./client/hello.ts" }, minify: false,
      outputDirectory: secondOutputDirectory, persistentCache,
    });
    for (const damaged of [name, ".vite/manifest.json", "integrity.json"]) {
      const target = path.join(cached, damaged);
      await writeFile(target, Buffer.alloc((await readFile(target)).length, 32));
      assert.equal((await rebuild()).cacheHit, false);
      assert.deepEqual(await readFile(path.join(secondOutputDirectory, name)), original);
      assert.equal((await rebuild()).cacheHit, true);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
