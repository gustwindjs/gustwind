import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { deserialize, serialize } from "node:v8";
import type { WorkerTasks as Tasks } from "../types.ts";
import { recordTask } from "../utilities/taskLogContext.ts";

type Entry = { stamp: string; digest: string; value: unknown };

// Only the watch worker may reuse code without a fresh stat. Its supervisor
// replaces the process on code/configuration changes, just like Node's ESM cache.
const watched = new AsyncLocalStorage<{ root: string; entries: Map<string, Entry> }>();
export const ignoredWatchPath = /(^|[/\\])(?:\.git|\.gustwind|node_modules|build|reports|\.release|\.wrangler|\.netlify|test-results|playwright-report)(?:[/\\]|$)/;

export function createWatchedModuleIndex(cwd: string) {
  const session = { root: path.resolve(cwd) + path.sep, entries: new Map<string, Entry>() };
  return <T>(run: () => T) => watched.run(session, run);
}

function watchedEntries(file: string, version: string) {
  if (!version.startsWith("gustwind:module:") || !/\.[cm]?[jt]sx?$/.test(file)) return;
  const session = watched.getStore();
  if (!session || !file.startsWith(session.root) || ignoredWatchPath.test(file.slice(session.root.length))) return;
  return session.entries;
}

// Keep parsed source data private, outside the published output directory.
// The build lock serializes writers for this output.
export function createIndexCache(cwd: string, output: string) {
  const id = createHash("sha256").update(output).digest("hex");
  const file = path.join(cwd, ".gustwind", "indexes", `${id}.bin`);
  const next = new Map<string, Entry>();
  const digests = new Map<string, string>();
  let previous: Promise<Map<string, Entry>> | undefined;
  let changed = false;

  async function restore(): Promise<Map<string, Entry>> {
    try {
      const entries = deserialize(await readFile(file));
      if (entries instanceof Map) return entries;
    } catch {
      // Missing, truncated or written by an incompatible V8 version.
    }
    return new Map();
  }

  function forTasks(tasks?: Tasks) {
    return async function indexFile<T>(
      source: string,
      version: string,
      parse: (text: string) => T | Promise<T>,
    ): Promise<T> {
      const absolute = path.resolve(cwd, source);
      if (tasks) recordTask(tasks, { type: "readTextFile", payload: { path: absolute, type: "" } });
      const key = JSON.stringify([absolute, version]);
      const modules = watchedEntries(absolute, version);
      const known = modules?.get(key);
      if (known) {
        next.set(key, known);
        digests.set(absolute, known.digest);
        return known.value as T;
      }
      const [old, info] = await Promise.all([
        previous ??= restore(),
        stat(absolute, { bigint: true }),
      ]);
      const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      const entry = next.get(key) ?? old.get(key);
      if (entry?.stamp === stamp && entry.digest) {
        modules?.set(key, entry);
        next.set(key, entry);
        digests.set(absolute, entry.digest);
        return entry.value as T;
      }
      const bytes = await readFile(absolute);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const value = await parse(bytes.toString("utf8"));
      const parsed = { stamp, digest, value };
      next.set(key, parsed);
      modules?.set(key, parsed);
      digests.set(absolute, digest);
      changed = true;
      return value;
    };
  }

  async function save() {
    if (!previous || (!changed && next.size === (await previous).size)) return;
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, serialize(next), { mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  // Keep machine-specific output identities out of the published manifest.
  async function rememberOutput(name: string, stamp: string, digest: string) {
    const key = JSON.stringify(["output", name, 1]);
    const old = (await (previous ??= restore())).get(key);
    const matches = old?.stamp === stamp && old.digest === digest;
    next.set(key, { stamp, digest, value: null });
    if (!matches) changed = true;
    return matches;
  }

  // Build-only records share the atomic, per-output snapshot. A record is
  // retained only if its owner uses it in this build.
  async function snapshot<T>(name: string) {
    const key = JSON.stringify(["snapshot", name]);
    const old = (await (previous ??= restore())).get(key);
    if (old) next.set(key, old);
    return {
      value: old?.value as T | undefined,
      set(value: T) {
        next.set(key, { stamp: "", digest: "", value });
        changed = true;
      },
    };
  }
  async function droppedSnapshot(name: string) {
    const key = JSON.stringify(["snapshot", name]);
    return !next.has(key) && (await previous)?.has(key);
  }
  return { id, output, forTasks, save, digests, rememberOutput, snapshot, droppedSnapshot };
}

export type IndexCache = ReturnType<typeof createIndexCache>;
