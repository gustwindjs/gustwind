import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { deserialize, serialize } from "node:v8";
import type { Tasks } from "../types.ts";
import { recordTask } from "../utilities/taskLogContext.ts";

type Entry = { stamp: string; value: unknown };

// Keep parsed source data private, outside the published output directory.
// The build lock serializes writers for this output.
export function createIndexCache(cwd: string, output: string) {
  const id = createHash("sha256").update(output).digest("hex");
  const file = path.join(cwd, ".gustwind", "indexes", `${id}.bin`);
  const next = new Map<string, Entry>();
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

  function forTasks(tasks: Tasks) {
    return async function indexFile<T>(
      source: string,
      version: string,
      parse: (text: string) => T | Promise<T>,
    ): Promise<T> {
      const absolute = path.resolve(cwd, source);
      recordTask(tasks, { type: "readTextFile", payload: { path: absolute, type: "" } });
      const key = JSON.stringify([absolute, version]);
      const [old, info] = await Promise.all([
        previous ??= restore(),
        stat(absolute, { bigint: true }),
      ]);
      const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      const entry = next.get(key) ?? old.get(key);
      if (entry?.stamp === stamp) {
        next.set(key, entry);
        return entry.value as T;
      }
      const value = await parse(await readFile(absolute, "utf8"));
      next.set(key, { stamp, value });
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

  return { forTasks, save };
}
