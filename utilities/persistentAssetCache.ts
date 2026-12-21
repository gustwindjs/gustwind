import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mapWithConcurrency } from "./concurrency.ts";
import { generatedAssets } from "./generatedAssets.ts";
import {
  copyFile,
  mkdir,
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
    return await readFile(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const data = await generate();
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return data;
}

async function persistentAssetExists(
  cwd: string,
  namespace: string,
  key: string,
  relativePath: string,
) {
  try {
    await stat(getPersistentAssetPath(cwd, namespace, key, relativePath));
    return true;
  } catch {
    return false;
  }
}

async function readPersistentAssetText(
  cwd: string,
  namespace: string,
  key: string,
  relativePath: string,
) {
  return await readFile(
    getPersistentAssetPath(cwd, namespace, key, relativePath),
    "utf8",
  );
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

async function writePersistentAssetText(
  cwd: string,
  namespace: string,
  key: string,
  relativePath: string,
  contents: string,
) {
  const targetPath = getPersistentAssetPath(cwd, namespace, key, relativePath);

  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, contents);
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

  await rm(cacheRoot, { recursive: true, force: true });

  for (const relativePath of normalizedPaths) {
    const sourcePath = path.join(sourceDirectory, relativePath);
    const targetPath = getPersistentAssetPath(
      cwd,
      namespace,
      key,
      relativePath,
    );

    await mkdir(path.dirname(targetPath), { recursive: true });
    const bytes = await readFile(sourcePath);
    await writeFile(targetPath, bytes);
    integrity[relativePath] = { stamp: await fileStamp(targetPath), digest: digest(bytes) };
    await generatedAssets()?.clientAsset(targetPath, sourcePath, true);
  }
  await writeFile(path.join(cacheRoot, "integrity.json"), JSON.stringify(integrity));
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
  persistentAssetExists,
  readAssetManifest,
  readPersistentAssetText,
  restorePersistentAssets,
  writePersistentAssets,
  writePersistentAssetText,
};
