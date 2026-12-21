import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mapWithConcurrency } from "./concurrency.ts";
import { generatedAssets } from "./generatedAssets.ts";
import { lockPublication } from "../gustwind-node/buildOutput.ts";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";

const PERSISTENT_ASSET_CACHE_ROOT = path.join(".gustwind", "persistent-assets");

async function cachedBinaryAsset(
  cwd: string,
  namespace: string,
  key: string,
  file: string,
  generate: () => Promise<Buffer>,
) {
  const target = getPersistentAssetPath(cwd, namespace, key, file);
  try {
    const [data, expected] = await Promise.all([
      readFile(target), readFile(`${target}.sha256`, "utf8"),
    ]);
    if (digest(data) === expected) return data;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const data = await generate();
  await mkdir(path.dirname(target), { recursive: true });
  await publish(target, data);
  await publish(`${target}.sha256`, digest(data));
  return data;
}

async function publish(target: string, data: Buffer | string) {
  const temporary = `${target}.${randomUUID()}`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

type Integrity = Record<string, { stamp: string; digest: string }>;

async function fileStamp(file: string) {
  const info = await stat(file, { bigint: true });
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function digest(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

// Verify the manifest before using any of its paths. Older caches without
// integrity records are rebuilt once. Publish the record last.
async function readAssetManifest(cwd: string, namespace: string, key: string, name: string) {
  const root = getPersistentAssetRoot(cwd, namespace, key);
  const integrity: Integrity = JSON.parse(await readFile(path.join(root, "integrity.json"), "utf8"));
  const bytes = await readFile(path.join(root, name));
  if (digest(bytes) !== integrity[name]?.digest) return;
  return { text: bytes.toString("utf8"), integrity };
}

async function restorePersistentAssets(
  cwd: string,
  namespace: string,
  key: string,
  outputDirectory: string,
  relativePaths: string[],
  integrity: Integrity,
) {
  const normalizedPaths = normalizeRelativePaths(relativePaths);
  const valid = await mapWithConcurrency(normalizedPaths, 8, async (name) => {
    if (!Object.hasOwn(integrity, name)) return false;
    const source = getPersistentAssetPath(cwd, namespace, key, name);
    const expected = integrity[name];
    try {
      return await fileStamp(source) === expected.stamp ||
        digest(await readFile(source)) === expected.digest;
    } catch {
      return false;
    }
  });
  if (!valid.every(Boolean)) return false;

  for (const relativePath of normalizedPaths) {
    const sourcePath = getPersistentAssetPath(
      cwd,
      namespace,
      key,
      relativePath,
    );
    const targetPath = path.join(outputDirectory, relativePath);

    if (await generatedAssets()?.clientAsset(sourcePath, targetPath)) continue;
    await mkdir(path.dirname(targetPath), { recursive: true });
    await copyFile(sourcePath, targetPath);
  }

  return true;
}

async function writePersistentAssets(
  cwd: string,
  namespace: string,
  key: string,
  sourceDirectory: string,
  relativePaths: string[],
) {
  const normalizedPaths = normalizeRelativePaths(relativePaths);
  const cacheRoot = getPersistentAssetRoot(cwd, namespace, key);
  const integrity: Integrity = Object.create(null);
  const parent = path.dirname(cacheRoot);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(`${cacheRoot}.stage-`);
  try {
    for (const name of normalizedPaths) {
      const target = path.join(staging, name);
      await mkdir(path.dirname(target), { recursive: true });
      const bytes = await readFile(path.join(sourceDirectory, name));
      await writeFile(target, bytes);
      integrity[name] = { stamp: await fileStamp(target), digest: digest(bytes) };
    }
    await writeFile(path.join(staging, "integrity.json"), JSON.stringify(integrity));
    // Compilation and staging are independent. Serialize only the short
    // publication step, leaving a concurrent winner's intact files in place.
    const release = await lockPublication(parent);
    try {
      if (!await matchesPublished(cacheRoot, integrity)) {
        const retired = `${staging}.old`;
        await rename(cacheRoot, retired).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
        try {
          await rename(staging, cacheRoot);
        } catch (error) {
          await rename(retired, cacheRoot).catch(() => undefined);
          throw error;
        }
        await rm(retired, { recursive: true, force: true });
      }
      const assets = generatedAssets();
      if (assets) for (const name of normalizedPaths) {
        await assets.clientAsset(path.join(cacheRoot, name), path.join(sourceDirectory, name), true);
      }
    } finally {
      await release();
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function matchesPublished(root: string, expected: Integrity) {
  try {
    const current: Integrity = JSON.parse(await readFile(path.join(root, "integrity.json"), "utf8"));
    for (const [name, { digest }] of Object.entries(expected)) {
      if (current[name]?.digest !== digest ||
        current[name].stamp !== await fileStamp(path.join(root, name))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getPersistentAssetPath(
  cwd: string,
  namespace: string,
  key: string,
  relativePath: string,
) {
  return path.join(getPersistentAssetRoot(cwd, namespace, key), relativePath);
}

function getPersistentAssetRoot(cwd: string, namespace: string, key: string) {
  return path.join(cwd, PERSISTENT_ASSET_CACHE_ROOT, namespace, key);
}

function normalizeRelativePaths(relativePaths: string[]) {
  return [...new Set(relativePaths)].sort();
}

export {
  cachedBinaryAsset,
  readAssetManifest,
  restorePersistentAssets,
  writePersistentAssets,
};
