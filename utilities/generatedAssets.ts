import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { IndexCache } from "../gustwind-node/indexCache.ts";
import { runWithConcurrency } from "./concurrency.ts";

type Asset = { stamp: string; key: string; afterWrite: boolean };
type Assets = Awaited<ReturnType<typeof createGeneratedAssets>>;
const storageKey = Symbol.for("gustwind.generatedAssets.v1");
const shared = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<Assets> };
const storage = shared[storageKey] ??= new AsyncLocalStorage<Assets>();

export function generatedAssets() {
  return storage.getStore();
}

export async function withGeneratedAssets<T>(index: IndexCache, build: () => Promise<T>) {
  return storage.run(await createGeneratedAssets(index), build);
}

async function stamp(file: string) {
  try {
    const info = await lstat(file, { bigint: true });
    if (info.isFile()) return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
}

async function createGeneratedAssets(index: IndexCache) {
  const record = await index.snapshot<Map<string, Asset>>("generated-assets:v1");
  const previous = record.value ?? new Map<string, Asset>();
  const next = new Map<string, Asset>();
  let afterWrite = false;
  let changed = false;

  function relative(file: string) {
    const name = path.relative(index.output, file);
    if (!name || name === ".." || name.startsWith(`..${path.sep}`) || path.isAbsolute(name)) return;
    return name;
  }

  function remember(name: string, value: Asset) {
    const old = previous.get(name);
    if (old?.stamp !== value.stamp || old.key !== value.key || old.afterWrite !== afterWrite) changed = true;
    next.set(name, value);
  }

  // A plugin can validate its own outputs without returning write tasks.
  function retain(file: string, current: string) {
    const name = relative(file);
    if (name) remember(name, { stamp: current, key: previous.get(name)?.key ?? "", afterWrite });
  }

  async function emit(file: string, key: string, produce?: () => Promise<void>) {
    const name = relative(file);
    if (!name) return false;
    const old = next.get(name) ?? previous.get(name);
    let current = await stamp(file);
    if (produce && !(old && old.key === key && current === old.stamp)) {
      await mkdir(path.dirname(file), { recursive: true });
      await produce();
      current = await stamp(file);
    }
    if (current) remember(name, { stamp: current, key, afterWrite });
    return true;
  }

  async function write(file: string, data: string | Uint8Array) {
    const key = createHash("sha256").update(data).digest("hex");
    return emit(file, key, async () => {
      if (!previous.has(path.relative(index.output, file))) {
        const existing = await readFile(file).catch(() => undefined);
        if (existing?.equals(Buffer.from(data))) return;
      }
      await writeFile(file, data);
    });
  }

  async function clientAsset(source: string, file: string, built = false) {
    const input = await stamp(source);
    if (!input) return false;
    return emit(file, `copy:${input}`, built ? undefined : () => copyFile(source, file));
  }

  // Remove obsolete HTML before search scans the site. Leave post-write
  // outputs alone until their plugins have reported which files survived.
  async function finishPhase() {
    const obsolete = [...previous].filter(([name, asset]) => asset.afterWrite === afterWrite && !next.has(name));
    await runWithConcurrency(obsolete, 16, async ([name, old]) => {
      const file = path.resolve(index.output, name);
      if (relative(file) === name && old.stamp && await stamp(file) === old.stamp) await unlink(file);
    });
    if (obsolete.length) changed = true;
    if (afterWrite && changed) record.set(next);
    afterWrite = true;
  }

  return { write, clientAsset, retain, finishPhase };
}
