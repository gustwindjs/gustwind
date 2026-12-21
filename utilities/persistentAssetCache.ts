import * as path from "node:path";
import { randomUUID } from "node:crypto";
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

async function restorePersistentAssets(
  cwd: string,
  namespace: string,
  key: string,
  outputDirectory: string,
  relativePaths: string[],
) {
  const normalizedPaths = normalizeRelativePaths(relativePaths);

  if (
    !(
      await Promise.all(
        normalizedPaths.map((relativePath) =>
          persistentAssetExists(cwd, namespace, key, relativePath),
        ),
      )
    ).every(Boolean)
  ) {
    return false;
  }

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
    await copyFile(sourcePath, targetPath);
    await generatedAssets()?.clientAsset(targetPath, sourcePath, true);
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
  persistentAssetExists,
  readPersistentAssetText,
  restorePersistentAssets,
  writePersistentAssets,
  writePersistentAssetText,
};
