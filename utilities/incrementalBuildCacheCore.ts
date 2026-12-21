import * as path from "node:path";
import { createHash } from "node:crypto";
import { fingerprint } from "./buildCache.ts";
import { runWithConcurrency } from "./concurrency.ts";
import { readModuleSource, withModuleSources } from "./moduleSource.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { findPackageJSON, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { createReadStream, createWriteStream, type Dirent } from "node:fs";
import { pipeline } from "node:stream/promises";
import { constants, createBrotliCompress, createBrotliDecompress } from "node:zlib";
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { BuildWorkerEvent, LoadApi, Route } from "../types.ts";

const CACHE_SCHEMA_VERSION = 6;
const CACHE_MANIFEST_PATH = path.join(".gustwind", "build-cache.json");
const CACHE_ARCHIVE_FORMAT = "tar+br";
const CACHE_ARCHIVE_PATH = path.join(".gustwind", "build-cache.tar.br");
const MISSING_DEPENDENCY_HASH = "(missing)";
const TAR_BLOCK_SIZE = 512;
const TAR_TYPE_FILE = "0";
const dependencyTaskTypes = new Set([
  "listDirectory",
  "loadJSON",
  "loadModule",
  "readTextFile",
] as const);

type DependencyTask = Extract<
  BuildWorkerEvent,
  { type: "listDirectory" | "loadJSON" | "loadModule" | "readTextFile" }
>;

type IncrementalBuildRouteCacheEntry = {
  outputMetadata: Record<string, { size: number; digest: string }>;
  noindex?: boolean;
  reads?: { collections: string[]; links: string[]; matches: string[] };
  dependencyTasks: DependencyTask[];
  fingerprint: string;
  outputPaths: string[];
};

type IncrementalBuildCache = {
  globalFingerprint?: string | null;
  archive?: IncrementalBuildCacheArchive;
  routes: Record<string, IncrementalBuildRouteCacheEntry>;
  schemaVersion: number;
};

type CacheManifest = Omit<IncrementalBuildCache, "routes"> & {
  tasks: DependencyTask[];
  routes: Record<string, Omit<IncrementalBuildRouteCacheEntry, "dependencyTasks"> & {
    dependencyTasks: number[];
  }>;
};

type IncrementalBuildCacheArchive = {
  size?: number;
  format: typeof CACHE_ARCHIVE_FORMAT;
  hash: string;
  path: string;
};

type TransferEstimate = {
  sampled: number;
  total: number;
  observed: number;
  outputs: number;
  remaining: number;
  archiveBytes: number;
  concurrency: number;
  requested: number;
  bytes: number;
  latency: number;
  completed: number;
};

type IncrementalBuildCacheSource =
  | {
      kind: "filesystem";
      rootDirectory: string;
    }
  | {
      readArchive?: (name: string) => Promise<Buffer | undefined>;
      transfer?: TransferEstimate;
      verified?: Map<string, { stamp: string; digest: string }>;
      kind: "http";
      rootUrl: string;
    };

async function clearCachedOutputs(
  outputDirectory: string,
  outputPaths: string[],
) {
  await Promise.all(
    outputPaths.map((outputPath) =>
      rm(path.join(outputDirectory, outputPath), {
        force: true,
        recursive: false,
      }),
    ),
  );
}

async function fetchCachedOutput(
  cacheSource: IncrementalBuildCacheSource,
  outputPath: string,
) {
  if (cacheSource.kind === "filesystem") {
    return await readFile(path.join(cacheSource.rootDirectory, outputPath));
  }

  const response = await fetch(joinUrl(cacheSource.rootUrl, outputPath));

  if (!response.ok) {
    throw new Error(
      `Failed to fetch cached output ${outputPath}: ${response.status} ${response.statusText}`,
    );
  }

  return Buffer.from(await response.arrayBuffer());
}

async function fetchCacheSourceFile(
  cacheSource: IncrementalBuildCacheSource,
  outputPath: string,
) {
  if (cacheSource.kind === "filesystem") {
    return await readFile(path.join(cacheSource.rootDirectory, outputPath));
  }

  const response = await fetch(joinUrl(cacheSource.rootUrl, outputPath));

  if (!response.ok) {
    throw new Error(
      `Failed to fetch cached file ${outputPath}: ${response.status} ${response.statusText}`,
    );
  }

  return Buffer.from(await response.arrayBuffer());
}

type RememberOutput = (name: string, stamp: string, digest: string) => Promise<boolean>;
type DependencyCache = {
  indexFile?: LoadApi["indexFile"];
  packages: Map<string, Promise<string>>;
  rememberOutput?: RememberOutput;
  digests?: ReadonlyMap<string, string>;
  hashes: Map<string, Promise<string | null>>;
  collections: WeakMap<object, string>;
};
// Plugins compiled separately from the CLI still share this build's digests.
const storageKey = Symbol.for("gustwind.dependencyCache.v1");
const shared = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<DependencyCache> };
const dependencyCache = shared[storageKey] ??= new AsyncLocalStorage<DependencyCache>();

function withDependencyCache<T>(
  build: () => Promise<T>,
  digests?: ReadonlyMap<string, string>,
  indexModule?: LoadApi["indexFile"],
  rememberOutput?: RememberOutput,
) {
  return withModuleSources(() =>
    dependencyCache.run({
      hashes: new Map(), packages: new Map(), collections: new WeakMap(),
      digests, rememberOutput, indexFile: indexModule,
    }, build),
    indexModule,
  );
}

async function hashDependencyTasks(cwd: string, tasks: DependencyTask[]) {
  return hashNormalizedDependencyTasks(cwd, normalizeDependencyTasks(tasks, cwd));
}

function packageDependencyTasks(): DependencyTask[] {
  return [
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml",
    "yarn.lock", "bun.lock", "bun.lockb", "deno.lock",
  ].map((file) => ({ type: "readTextFile", payload: { path: file, type: "dependencies" } }));
}

async function hashNormalizedDependencyTasks(cwd: string, tasks: DependencyTask[], route = false) {
  const hash = createHash("sha256");

  for (const task of tasks) {
    const dependencyHash = await hashDependencyTask(cwd, task, route);

    if (!dependencyHash) {
      return null;
    }

    updateDependencyTaskHash(hash, task, dependencyHash);
  }

  return hash.digest("hex");
}

async function hashDependencyTask(cwd: string, task: DependencyTask, route: boolean) {
  const dependencyPath = resolveDependencyPath(cwd, task.payload.path);
  const hashDependency = dependencyTaskHashers[task.type];

  if (!dependencyPath) return null;
  const hashes = dependencyCache.getStore()?.hashes;
  // load.dir exposes names only. Contents read via load.textFile etc. have
  // independent tasks. Keep the conservative global plugin directory hashes.
  const listing = task.type === "listDirectory" && (route || task.payload.type === "copyAssets")
    ? task.payload : undefined;
  const key = listing
    ? JSON.stringify(["listing", dependencyPath, listing.extension, listing.recursive])
    : `${task.type === "loadJSON" ? "readTextFile" : task.type}:${dependencyPath}`;
  const cached = hashes?.get(key);
  if (cached) return cached;

  const pending = task.type === "readTextFile" && task.payload.type === "dependencies"
    ? hashFile(dependencyPath, true)
    : listing
    ? hashDirectory(dependencyPath, listing)
    : hashDependency(dependencyPath);
  hashes?.set(key, pending);
  return pending;
}

const dependencyTaskHashers: Record<
  DependencyTask["type"],
  (dependencyPath: string | null) => Promise<string | null>
> = {
  listDirectory: hashDirectory,
  loadJSON: hashFile,
  loadModule: (dependencyPath) => hashModule(dependencyPath, new Set()),
  readTextFile: hashFile,
};

function updateDependencyTaskHash(
  hash: ReturnType<typeof createHash>,
  task: DependencyTask,
  dependencyHash: string,
) {
  hash.update(task.type);
  hash.update("\n");
  hash.update(task.payload.path);
  hash.update("\n");
  hash.update(dependencyHash);
  hash.update("\n");
}

async function hashRouteFingerprint(
  cwd: string,
  globalFingerprint: string | null,
  route: Route,
  dependencyTasks: DependencyTask[],
) {
  if (!globalFingerprint) {
    return null;
  }

  // Both freshly collected and persisted route tasks are already canonical.
  const dependencyFingerprint = await hashNormalizedDependencyTasks(cwd, dependencyTasks, true);

  if (!dependencyFingerprint) {
    return null;
  }

  return fingerprint(
    `${globalFingerprint}\n${stableStringify(route, true)}\n${dependencyFingerprint}`,
  );
}

function normalizeDependencyTasks(
  tasks: BuildWorkerEvent[],
  cwd?: string,
): DependencyTask[] {
  const unique = new Map<string, DependencyTask>();
  for (const task of tasks) {
    if (!isDependencyTask(task)) continue;
    const normalized = {
      ...task,
      payload: {
        ...task.payload,
        path: cwd
          ? normalizeDependencyPath(cwd, task.payload.path)
          : task.payload.path,
      },
    };
    const key = stableStringify(normalized);
    if (!unique.has(key)) unique.set(key, normalized);
  }
  return [...unique].sort(([a], [b]) => a.localeCompare(b)).map(([, task]) => task);
}

function isDependencyTask(task: BuildWorkerEvent): task is DependencyTask {
  return dependencyTaskTypes.has(task.type as DependencyTask["type"]);
}

async function outputStamp(file: string, size: number) {
  const info = await stat(file, { bigint: true });
  if (!info.isFile() || info.size !== BigInt(size)) throw new Error(`Unexpected output size: ${file}`);
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function recordOutputMetadata(directory: string, outputs: Map<string, string | Uint8Array>) {
  return Object.fromEntries(await Promise.all([...outputs].map(async ([name, data]) => {
    const size = Buffer.byteLength(data);
    const digest = createHash("sha256").update(data).digest("hex");
    const stamp = await outputStamp(path.join(directory, name), size);
    await dependencyCache.getStore()?.rememberOutput?.(name, stamp, digest);
    return [name, { size, digest }] as const;
  })));
}

async function validateCachedOutputs(
  directory: string,
  entry: IncrementalBuildRouteCacheEntry,
  source: IncrementalBuildCacheSource,
) {
  const local = shouldSkipCacheRestore(source, directory);
  // Finish all reads before the caller clears a rejected route.
  for (const name of entry.outputPaths) {
    const file = path.join(directory, name);
    const expected = entry.outputMetadata[name];
    const stamp = await outputStamp(file, expected.size);
    const known = await dependencyCache.getStore()?.rememberOutput?.(name, stamp, expected.digest);
    if (local && known) continue;
    const verified = source.kind === "http" ? source.verified?.get(toTarPath(name)) : undefined;
    if (verified?.stamp === stamp && verified.digest === expected.digest) continue;
    const digest = createHash("sha256").update(await readFile(file)).digest("hex");
    if (digest !== expected.digest) throw new Error(`Cached output changed: ${name}`);
  }
  return entry;
}

async function readIncrementalBuildCache(
  cwd: string,
  cacheFrom: string,
): Promise<
  | { cache: IncrementalBuildCache; source: IncrementalBuildCacheSource }
  | undefined
> {
  const source = resolveCacheSource(cwd, cacheFrom);

  try {
    const manifest =
      source.kind === "filesystem"
        ? await readFile(
            path.join(source.rootDirectory, CACHE_MANIFEST_PATH),
            "utf8",
          )
        : await fetch(joinUrl(source.rootUrl, CACHE_MANIFEST_PATH)).then(
            async (response) => {
              if (!response.ok) {
                throw new Error(
                  `Failed to fetch cache manifest: ${response.status}`,
                );
              }

              return await response.text();
            },
          );
    const { schemaVersion, globalFingerprint, archive, routes, tasks } = JSON.parse(manifest) as CacheManifest;
    if (!routes || typeof routes !== "object" || Array.isArray(routes) ||
      schemaVersion !== CACHE_SCHEMA_VERSION || !Array.isArray(tasks) ||
      !tasks.every(isDependencyTask)) return;
    const expanded: IncrementalBuildCache["routes"] = Object.create(null);
    for (const [url, route] of Object.entries(routes)) {
      const { outputPaths, outputMetadata } = route;
      if (!Array.isArray(outputPaths) || !outputPaths.length || outputPaths.some((name) =>
        !isSafeRelativeOutputPath(name) || !Object.hasOwn(outputMetadata, name) ||
        !Number.isSafeInteger(outputMetadata[name].size) || outputMetadata[name].size < 0 ||
        !/^[a-f0-9]{64}$/.test(outputMetadata[name].digest)
      )) return;
      const dependencyTasks = route.dependencyTasks.map((id) => {
        if (!Number.isInteger(id) || !tasks[id]) throw new Error("Invalid task reference");
        return tasks[id];
      });
      expanded[url] = { ...route, dependencyTasks };
    }
    return { cache: { schemaVersion, globalFingerprint, archive, routes: expanded }, source };
  } catch {
    return;
  }
}

async function removeDeletedRouteOutputs(
  outputDirectory: string,
  previousCache: IncrementalBuildCache | undefined,
  nextRouteUrls: string[],
) {
  if (!previousCache) {
    return;
  }

  const nextRouteSet = new Set(nextRouteUrls);

  const removed = Object.entries(previousCache.routes)
    .filter(([url]) => !nextRouteSet.has(url));
  await runWithConcurrency(removed, 12, async ([, entry]) => {
    for (const name of entry.outputPaths) {
      const file = path.join(outputDirectory, name);
      const expected = entry.outputMetadata[name];
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size !== expected.size) continue;
        const digest = createHash("sha256").update(await readFile(file)).digest("hex");
        if (digest === expected.digest) await rm(file, { force: true });
      } catch (error) {
        if (!isMissingFileError(error)) throw error;
      }
    }
  });
}

async function restoreCachedOutputs(
  cacheSource: IncrementalBuildCacheSource,
  outputDirectory: string,
  outputPaths: string[],
  metadata: IncrementalBuildRouteCacheEntry["outputMetadata"],
) {
  for (const outputPath of outputPaths) {
    if (shouldSkipCacheRestore(cacheSource, outputDirectory)) {
      continue;
    }

    await restoreCachedOutput(cacheSource, outputDirectory, outputPath, metadata[outputPath].size);
  }
}

function shouldSkipCacheRestore(
  cacheSource: IncrementalBuildCacheSource,
  outputDirectory: string,
) {
  return (
    cacheSource.kind === "filesystem" &&
    path.resolve(cacheSource.rootDirectory) === path.resolve(outputDirectory)
  );
}

async function restoreCachedOutput(
  cacheSource: IncrementalBuildCacheSource,
  outputDirectory: string,
  outputPath: string,
  size: number,
) {
  const targetPath = path.join(outputDirectory, outputPath);

  await mkdir(path.dirname(targetPath), { recursive: true });

  if (cacheSource.kind === "filesystem") {
    await cp(path.join(cacheSource.rootDirectory, outputPath), targetPath, {
      force: true,
    });
    return;
  }

  const transfer = cacheSource.transfer;
  if (transfer && preferIndividual(transfer, size)) {
    transfer.requested++;
    transfer.bytes += size;
    const start = performance.now();
    const individual = await fetchCachedOutput(cacheSource, outputPath).catch(() => undefined);
    if (individual) {
      transfer.latency += performance.now() - start;
      transfer.completed++;
      await writeFile(targetPath, individual);
      return;
    }
    // Archive-only deployments cannot serve individual paths.
  }
  delete cacheSource.transfer;
  const data = await cacheSource.readArchive?.(toTarPath(outputPath));
  if (!data) {
    await writeFile(targetPath, await fetchCachedOutput(cacheSource, outputPath));
    return;
  }
  await writeFile(targetPath, data);
  cacheSource.verified ??= new Map();
  cacheSource.verified.set(toTarPath(outputPath), {
    stamp: await outputStamp(targetPath, data.length),
    digest: createHash("sha256").update(data).digest("hex"),
  });
}

function preferIndividual(plan: TransferEstimate, size: number) {
  if (size >= plan.archiveBytes) return false;
  // Compare future costs only: bytes already received cannot be recovered.
  // A sparse sample is an estimate, never a hard request cutoff.
  // Adjacent hits within a single stratum can all belong to one layout.
  // Expand the forecast only as workers cover more of the site.
  const coverage = plan.observed * plan.sampled / plan.total;
  const density = plan.outputs / (plan.sampled + plan.observed);
  const predicted = plan.outputs - plan.requested + Math.ceil(plan.remaining * density);
  const horizon = 1 + Math.ceil(plan.requested * coverage);
  const remaining = Math.max(1, Math.min(horizon, predicted));
  const meanSize = plan.requested ? plan.bytes / plan.requested : size;
  const latency = plan.completed ? plan.latency / plan.completed : 0;
  const waves = Math.ceil(remaining / Math.max(1, plan.concurrency));
  // Approximate a 10 MB/s connection for the latency/bytes tradeoff.
  return size + (remaining - 1) * meanSize + (waves - 1) * latency * 10000 < plan.archiveBytes;
}

function toRelativeOutputPath(outputDirectory: string, outputPath: string) {
  return path.relative(outputDirectory, outputPath);
}

async function clearIncrementalBuildCache(outputDirectory: string) {
  await Promise.all([CACHE_MANIFEST_PATH, CACHE_ARCHIVE_PATH].map((file) =>
    rm(path.join(outputDirectory, file), { force: true })
  ));
}

async function writeIncrementalBuildCache(
  outputDirectory: string,
  routes: Record<string, IncrementalBuildRouteCacheEntry>,
  previous?: IncrementalBuildCache,
  publishArchive = false,
  globalFingerprint?: string | null,
  saveIndex?: () => Promise<void>,
) {
  const cachePath = path.join(outputDirectory, CACHE_MANIFEST_PATH);
  // Only local hits keep the exact previous entry object.
  if (
    previous && previous.globalFingerprint === globalFingerprint &&
    Object.keys(previous.routes).length === Object.keys(routes).length &&
    Object.entries(routes).every(([url, entry]) => previous.routes[url] === entry) &&
    (publishArchive
      ? isSupportedCacheArchive(previous.archive) &&
        previous.archive.path === CACHE_ARCHIVE_PATH &&
        await archiveMatches(outputDirectory, previous.archive.hash)
      : !previous.archive)
  ) return saveIndex?.();

  const archive = publishArchive
    ? await writeIncrementalBuildCacheArchive(outputDirectory, getArchiveEntries(routes))
    : undefined;
  if (!publishArchive) {
    await rm(path.join(outputDirectory, CACHE_ARCHIVE_PATH), { force: true });
  }
  // Persist archive stamps too, but never publish a new manifest if saving fails.
  await saveIndex?.();

  await mkdir(path.dirname(cachePath), { recursive: true });
  const ids = new Map<string, number>();
  const tasks: DependencyTask[] = [];
  const compact = Object.fromEntries(Object.entries(routes).map(([url, route]) => {
    const dependencyTasks = route.dependencyTasks.map((task) => {
      const key = JSON.stringify(task);
      const id = ids.get(key);
      if (id !== undefined) return id;
      ids.set(key, tasks.length);
      return tasks.push(task) - 1;
    });
    return [url, { ...route, dependencyTasks }];
  }));
  const temporary = `${cachePath}.tmp`;
  // The output lock gives this writer exclusive use of the staging path.
  await rm(temporary, { force: true });
  try {
    await writeFile(temporary, JSON.stringify({
      archive, globalFingerprint, routes: compact, tasks, schemaVersion: CACHE_SCHEMA_VERSION,
    } satisfies CacheManifest) + "\n", { flag: "wx" });
    await rename(temporary, cachePath);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function prepareIncrementalBuildCacheArchive(
  cache: IncrementalBuildCache,
  cacheSource: IncrementalBuildCacheSource,
  measure: <T>(fn: () => Promise<T>) => Promise<T>,
) {
  const descriptor = cache.archive;
  if (cacheSource.kind !== "http" || !isSupportedCacheArchive(descriptor)) return;
  // The first eligible route starts one download. Workers can release their
  // matched contexts immediately after each hit or fallback render.
  let pending: Promise<Awaited<ReturnType<typeof openTarArchive>> | undefined> | undefined;
  cacheSource.readArchive = async (name) => {
    pending ??= measure(async () => {
      const archive = await fetchCacheSourceFile(cacheSource, descriptor.path);
      if (hashArchive(archive) !== descriptor.hash) return;
      return openTarArchive(archive, getArchiveEntries(cache.routes));
    }).catch(() => undefined);
    return (await pending)?.read(name);
  };
  return async () => {
    delete cacheSource.readArchive;
    await (await pending)?.close();
  };
}

async function archiveMatches(outputDirectory: string, expected: string) {
  const file = path.join(outputDirectory, CACHE_ARCHIVE_PATH);
  const hash = createHash("sha256");
  try {
    if (await rememberArchive(file, expected)) return true;
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk);
    }
    return `sha256-${hash.digest("base64")}` === expected;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

async function rememberArchive(file: string, digest: string) {
  const remember = dependencyCache.getStore()?.rememberOutput;
  if (!remember) return false;
  const info = await stat(file, { bigint: true });
  if (!info.isFile()) return false;
  const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  return remember(CACHE_ARCHIVE_PATH, stamp, digest);
}

async function writeIncrementalBuildCacheArchive(
  outputDirectory: string,
  entries: ArchiveEntry[],
): Promise<IncrementalBuildCacheArchive | undefined> {
  if (!entries.length) {
    return;
  }

  const archivePath = path.join(outputDirectory, CACHE_ARCHIVE_PATH);
  await mkdir(path.dirname(archivePath), { recursive: true });
  const temporary = `${archivePath}.tmp`;
  const hash = createHash("sha256");
  const compressor = createBrotliCompress({
    params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
  });
  compressor.on("data", (chunk) => hash.update(chunk));
  try {
    await pipeline(
      tarChunks(outputDirectory, entries),
      compressor,
      createWriteStream(temporary),
    );
    await rename(temporary, archivePath);
  } finally {
    await rm(temporary, { force: true });
  }

  const digest = `sha256-${hash.digest("base64")}`;
  await rememberArchive(archivePath, digest);
  return {
    format: CACHE_ARCHIVE_FORMAT,
    hash: digest,
    size: (await stat(archivePath)).size,
    path: CACHE_ARCHIVE_PATH,
  };
}

type ArchiveEntry = { name: string; size: number };

function getArchiveEntries(
  routes: Record<string, IncrementalBuildRouteCacheEntry>,
): ArchiveEntry[] {
  const sizes = new Map<string, number>();
  for (const { outputPaths, outputMetadata } of Object.values(routes)) {
    for (const name of outputPaths) {
      if (isSafeRelativeOutputPath(name)) sizes.set(name, outputMetadata[name].size);
    }
  }
  return [...sizes.keys()].sort().map((name) => ({ name, size: sizes.get(name)! }));
}

function isSupportedCacheArchive(
  archive: IncrementalBuildCache["archive"],
): archive is IncrementalBuildCacheArchive {
  return (
    archive?.format === CACHE_ARCHIVE_FORMAT &&
    typeof archive.hash === "string" &&
    archive.hash.startsWith("sha256-") &&
    typeof archive.path === "string" &&
    isSafeRelativeOutputPath(archive.path)
  );
}

function hashArchive(archive: Buffer) {
  return `sha256-${createHash("sha256").update(archive).digest("base64")}`;
}

async function* tarChunks(
  rootDirectory: string,
  entries: ArchiveEntry[],
) {
  // Keep reads parallel and tar order deterministic. Large files get their
  // own batch, so a group of images cannot all be buffered at once.
  for (let start = 0; start < entries.length;) {
    let end = start + 1;
    let bytes = entries[start].size;
    while (end < entries.length && end - start < 16 && bytes + entries[end].size <= 4 * 1024 ** 2) {
      bytes += entries[end++].size;
    }
    const files = await Promise.all(entries.slice(start, end).map(async ({ name }) =>
      readFile(path.join(rootDirectory, name))
    ));
    const chunks = files.flatMap((data, i) => [
      createTarFileHeader(entries[start + i].name, data.length), data, createTarPadding(data.length),
    ]);
    // Amortize compressor calls for small pages without copying large files.
    if (bytes <= 256 * 1024) yield Buffer.concat(chunks);
    else yield* chunks;
    start = end;
  }

  yield Buffer.alloc(TAR_BLOCK_SIZE * 2);
}

function createTarFileHeader(outputPath: string, size: number) {
  const header = Buffer.alloc(TAR_BLOCK_SIZE);
  const normalizedPath = toTarPath(outputPath);
  const { name, prefix } = splitTarPath(normalizedPath);

  writeTarString(header, name, 0, 100);
  writeTarOctal(header, 0o644, 100, 8);
  writeTarOctal(header, 0, 108, 8);
  writeTarOctal(header, 0, 116, 8);
  writeTarOctal(header, size, 124, 12);
  writeTarOctal(header, 0, 136, 12);
  header.fill(0x20, 148, 156);
  writeTarString(header, TAR_TYPE_FILE, 156, 1);
  writeTarString(header, "ustar", 257, 6);
  writeTarString(header, "00", 263, 2);
  writeTarString(header, prefix, 345, 155);
  writeTarOctal(header, tarChecksum(header), 148, 8);

  return header;
}

function splitTarPath(outputPath: string) {
  if (Buffer.byteLength(outputPath) <= 100) {
    return { name: outputPath, prefix: "" };
  }

  for (let index = outputPath.lastIndexOf("/"); index > 0; index = outputPath.lastIndexOf("/", index - 1)) {
    const prefix = outputPath.slice(0, index);
    const name = outputPath.slice(index + 1);

    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
      return { name, prefix };
    }
  }

  throw new Error(`Cached output path is too long for cache archive: ${outputPath}`);
}

function writeTarString(
  header: Buffer,
  value: string,
  offset: number,
  length: number,
) {
  header.write(value, offset, length, "utf8");
}

function writeTarOctal(
  header: Buffer,
  value: number,
  offset: number,
  length: number,
) {
  const octal = value.toString(8).padStart(length - 1, "0");
  header.write(octal.slice(-(length - 1)) + "\0", offset, length, "ascii");
}

function tarChecksum(header: Buffer) {
  return header.reduce((total, value) => total + value, 0);
}

function createTarPadding(size: number) {
  const padding = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

  return Buffer.alloc(padding);
}

async function openTarArchive(archive: Buffer, entries: ArchiveEntry[]) {
  // tarChunks emits sorted, padded records. Index their offsets from the
  // manifest and check the actual header before returning any bytes.
  const locations = new Map<string, { offset: number; size: number }>();
  let length = 0;
  for (const { name, size } of entries) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid output size");
    locations.set(toTarPath(name), { offset: length, size });
    length += TAR_BLOCK_SIZE * (1 + Math.ceil(size / TAR_BLOCK_SIZE));
  }
  length += TAR_BLOCK_SIZE * 2;
  let directory: string | undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  const memory = length <= 4 * 1024 ** 2 ? Buffer.alloc(length) : undefined;
  async function close() {
    try {
      await handle?.close();
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
  try {
    if (!memory) {
      directory = await mkdtemp(path.join(tmpdir(), "gustwind-archive-"));
      handle = await open(path.join(directory, "outputs.tar"), "wx+", 0o600);
    }
    let written = 0;
    await pipeline([archive], createBrotliDecompress({ chunkSize: 65536 }), async (chunks) => {
      for await (const chunk of chunks) {
        if (written + chunk.length > length) throw new Error("Oversized cache archive");
        if (memory) memory.set(chunk, written);
        else await handle!.writeFile(chunk);
        written += chunk.length;
      }
    });
    if (written !== length) throw new Error("Incomplete cache archive");
    return { close, read };
  } catch (error) {
    await close();
    throw error;
  }

  async function read(name: string) {
    const location = locations.get(name);
    if (!location) return;
    const { offset, size } = location;
    const count = TAR_BLOCK_SIZE + size;
    const record = memory?.subarray(offset, offset + count) ?? Buffer.alloc(count);
    if (handle) {
      let pos = 0;
      while (pos < count) {
        const { bytesRead } = await handle.read(record, pos, count - pos, offset + pos);
        if (!bytesRead) return;
        pos += bytesRead;
      }
    }
    const header = record.subarray(0, TAR_BLOCK_SIZE);
    if (readTarPath(header) !== name || readTarOctal(header, 124, 12) !== size ||
      header[156] !== TAR_TYPE_FILE.charCodeAt(0)) return;
    return record.subarray(TAR_BLOCK_SIZE);
  }
}

function readTarPath(header: Buffer) {
  const name = readTarString(header, 0, 100);
  const prefix = readTarString(header, 345, 155);

  return prefix ? `${prefix}/${name}` : name;
}

function readTarString(header: Buffer, offset: number, length: number) {
  const end = header.indexOf(0, offset);
  const valueEnd = end === -1 || end > offset + length ? offset + length : end;

  return header.toString("utf8", offset, valueEnd);
}

function readTarOctal(header: Buffer, offset: number, length: number) {
  const value = readTarString(header, offset, length).trim();

  return value ? Number.parseInt(value, 8) : 0;
}

function toTarPath(outputPath: string) {
  return outputPath.split(path.sep).join("/");
}

function isSafeRelativeOutputPath(outputPath: string) {
  const normalized = path.posix.normalize(toTarPath(outputPath));

  return (
    Boolean(outputPath) &&
    !path.posix.isAbsolute(normalized) &&
    normalized !== ".." &&
    !normalized.startsWith("../")
  );
}

async function hashDirectory(
  directoryPath: string | null,
  listing?: { extension?: string; recursive?: boolean },
): Promise<string | null> {
  if (!directoryPath) {
    return null;
  }

  const entries = await collectFiles(directoryPath, listing ? !!listing.recursive : true);

  if (!entries) {
    return createHash("sha256").update(MISSING_DEPENDENCY_HASH).digest("hex");
  }

  const hash = createHash("sha256");

  for (const filePath of entries) {
    if (listing?.extension && !filePath.endsWith(listing.extension)) continue;
    hash.update(path.relative(directoryPath, filePath));
    hash.update("\n");
    if (listing) continue;
    hash.update(await readFile(filePath));
    hash.update("\n");
  }

  return hash.digest("hex");
}

async function collectFiles(
  directoryPath: string,
  recursive = true,
): Promise<string[] | undefined> {
  const entries = await readDirectoryEntries(directoryPath);

  if (!entries) {
    return;
  }

  const files: string[] = [];

  for (const entry of entries) {
    if (!recursive && entry.isDirectory()) continue;
    const entryPath = path.join(directoryPath, entry.name);
    await collectDirectoryEntryFiles(files, entryPath, entry);
  }

  return files.sort();
}

async function readDirectoryEntries(directoryPath: string) {
  try {
    return await readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) {
      return;
    }

    throw error;
  }
}

async function collectDirectoryEntryFiles(
  files: string[],
  entryPath: string,
  entry: Dirent,
) {
  if (entry.isDirectory()) {
    files.push(...((await collectFiles(entryPath)) || []));
  } else if (entry.isFile()) {
    files.push(entryPath);
  }
}

async function hashFile(filePath: string | null, persist = false): Promise<string | null> {
  if (!filePath) {
    return null;
  }

  const cache = dependencyCache.getStore();
  const indexed = cache?.digests?.get(filePath);
  if (indexed) return indexed;
  try {
    if (persist && cache?.indexFile && cache.digests) {
      // indexFile records a digest of the original bytes, including binary locks.
      await cache.indexFile(filePath, "dependency:bytes:v1", () => null);
      const digest = cache.digests.get(filePath);
      if (digest) return digest;
    }
    return createHash("sha256")
      .update(await readFile(filePath))
      .digest("hex");
  } catch (error) {
    if (isMissingFileError(error)) {
      return createHash("sha256").update(MISSING_DEPENDENCY_HASH).digest("hex");
    }

    throw error;
  }
}

async function hashModule(
  modulePath: string | null,
  visitedPaths: Set<string>,
): Promise<string | null> {
  if (!modulePath) {
    return null;
  }

  if (visitedPaths.has(modulePath)) {
    return "";
  }

  visitedPaths.add(modulePath);
  const parsed = await readModuleSource(modulePath).catch((error) => {
    if (isMissingFileError(error)) return undefined;
    throw error;
  });
  if (!parsed) return hashMissingDependency();

  const hash = createHash("sha256");

  hash.update(parsed.digest);
  hash.update("\n");

  return hashModuleImports(hash, modulePath, parsed.specifiers, visitedPaths);
}

async function hashModuleImports(
  hash: ReturnType<typeof createHash>,
  modulePath: string,
  specifiers: string[],
  visitedPaths: Set<string>,
) {
  for (const specifier of specifiers) {
    const specifierHash = await hashImportSpecifier(
      modulePath,
      specifier,
      visitedPaths,
    );
    if (specifierHash === null) {
      return null;
    }

    hash.update(specifierHash);
    hash.update("\n");
  }

  return hash.digest("hex");
}

function hashMissingDependency() {
  return createHash("sha256").update(MISSING_DEPENDENCY_HASH).digest("hex");
}

async function hashImportSpecifier(
  modulePath: string,
  specifier: string,
  visitedPaths: Set<string>,
) {
  const dependencyPath = resolveImportedModulePath(modulePath, specifier);

  if (dependencyPath === null) {
    return null;
  }

  if (!dependencyPath) {
    if (isBuiltin(specifier) || specifier.startsWith("node:")) return specifier;
    const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    const cache = dependencyCache.getStore()?.packages;
    const key = `${path.dirname(modulePath)}\0${name}`;
    let pending = cache?.get(key);
    if (!pending) {
      pending = packageDigest(name, modulePath);
      cache?.set(key, pending);
    }
    return `${specifier}:${await pending}`;
  }

  return (await hashModule(dependencyPath, visitedPaths)) || "";
}

async function packageDigest(name: string, importer: string) {
  let manifest: string | undefined;
  try {
    manifest = findPackageJSON(name, importer);
  } catch {
    // Optional modules and aliases need not be installed.
  }
  if (!manifest) return "(unresolved)";
  const cache = dependencyCache.getStore()?.packages;
  const known = cache?.get(manifest);
  if (known) return known;
  const pending = hashFile(manifest, true).then((digest) => digest ?? "(missing)");
  cache?.set(manifest, pending);
  return pending;
}

function resolveCacheSource(
  cwd: string,
  cacheFrom: string,
): IncrementalBuildCacheSource {
  if (cacheFrom.startsWith("http://") || cacheFrom.startsWith("https://")) {
    return {
      kind: "http",
      rootUrl: cacheFrom.replace(/\/+$/, ""),
    };
  }

  return {
    kind: "filesystem",
    rootDirectory: path.resolve(cwd, cacheFrom),
  };
}

function resolveDependencyPath(cwd: string, targetPath: string) {
  if (isRemotePath(targetPath)) {
    return null;
  }

  if (isFileUrl(targetPath)) {
    return fileURLToPath(targetPath);
  }

  return path.isAbsolute(targetPath)
    ? targetPath
    : path.resolve(cwd, targetPath);
}

function normalizeDependencyPath(cwd: string, targetPath: string) {
  if (isRemotePath(targetPath)) {
    return targetPath;
  }

  const absolutePath = getAbsoluteDependencyPath(cwd, targetPath);
  const relativePath = path.relative(cwd, absolutePath);

  if (isRootRelativePath(relativePath)) {
    return ".";
  }

  if (isOutsideRoot(relativePath)) {
    return absolutePath;
  }

  return relativePath;
}

function isRootRelativePath(relativePath: string) {
  return !relativePath || relativePath === ".";
}

function getAbsoluteDependencyPath(cwd: string, targetPath: string) {
  if (isFileUrl(targetPath)) {
    return fileURLToPath(targetPath);
  }

  return path.isAbsolute(targetPath)
    ? targetPath
    : path.resolve(cwd, targetPath);
}

function isOutsideRoot(relativePath: string) {
  return (
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  );
}

function resolveImportedModulePath(modulePath: string, specifier: string) {
  return resolveImportSpecifiers
    .find(({ matches }) => matches(specifier))
    ?.resolve(modulePath, specifier);
}

const resolveImportSpecifiers = [
  {
    matches: isRemotePath,
    resolve: () => null,
  },
  {
    matches: isFileUrl,
    resolve: (_modulePath: string, specifier: string) =>
      fileURLToPath(specifier),
  },
  {
    matches: path.isAbsolute,
    resolve: (_modulePath: string, specifier: string) => specifier,
  },
  {
    matches: isRelativePath,
    resolve: resolveRelativeModulePath,
  },
] satisfies {
  matches: (targetPath: string) => boolean;
  resolve: (modulePath: string, specifier: string) => string | null | undefined;
}[];

function isRemotePath(targetPath: string) {
  return targetPath.startsWith("http://") || targetPath.startsWith("https://");
}

function isFileUrl(targetPath: string) {
  return targetPath.startsWith("file:");
}

function isRelativePath(targetPath: string) {
  return targetPath.startsWith("./") || targetPath.startsWith("../");
}

function resolveRelativeModulePath(modulePath: string, specifier: string) {
  const resolvedPath = path.resolve(path.dirname(modulePath), specifier);

  return path.extname(resolvedPath) ? resolvedPath : undefined;
}

function joinUrl(baseUrl: string, relativePath: string) {
  return `${baseUrl}/${relativePath.replace(/^\/+/, "").replaceAll(path.sep, "/")}`;
}

function stableStringify(value: unknown, shareArrays = false): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (value instanceof Date) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (shareArrays) {
      const collections = dependencyCache.getStore()?.collections;
      const cached = collections?.get(value);
      if (cached) return cached;
      const digest = `array:${fingerprint(stableStringify(value))}`;
      collections?.set(value, digest);
      return digest;
    }
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  return `{${Object.keys(value)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key], shareArrays)}`,
    )
    .join(",")}}`;
}

function isMissingFileError(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export {
  withDependencyCache,
  CACHE_MANIFEST_PATH,
  clearIncrementalBuildCache,
  clearCachedOutputs,
  hashDependencyTasks,
  hashNormalizedDependencyTasks,
  hashRouteFingerprint,
  normalizeDependencyTasks,
  packageDependencyTasks,
  recordOutputMetadata,
  validateCachedOutputs,
  readIncrementalBuildCache,
  removeDeletedRouteOutputs,
  prepareIncrementalBuildCacheArchive,
  restoreCachedOutputs,
  toRelativeOutputPath,
  writeIncrementalBuildCache,
};
export type {
  DependencyTask,
  IncrementalBuildCache,
  IncrementalBuildRouteCacheEntry,
  IncrementalBuildCacheSource,
};
