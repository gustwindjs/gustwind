import { copyFile, cp, lstat, mkdir, readdir, unlink } from "node:fs/promises";
import * as path from "node:path";
import { runWithConcurrency } from "../utilities/concurrency.ts";
import type { Tasks } from "../types.ts";
import type { IndexCache } from "./indexCache.ts";

type Copy = Extract<Tasks[number], { type: "copyFiles" }>["payload"];
type Asset = { source: string; target: string };

async function inspect(file: string) {
  try {
    const info = await lstat(file, { bigint: true });
    return { info, stamp: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` };
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
}

export async function createAssetCopier(index: IndexCache, output: string) {
  const record = await index.snapshot<Map<string, Asset>>("copied-assets:v1");
  const previous = record.value ?? new Map<string, Asset>();
  const next = new Map<string, Asset>();
  let changed = false;

  async function copy({ inputDirectory, outputDirectory, outputPath }: Copy) {
    const root = path.join(outputDirectory, outputPath);
    const relative = path.relative(output, root);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !(await lstat(inputDirectory)).isDirectory()) {
      return cp(inputDirectory, root, { recursive: true, force: true });
    }
    const files: string[] = [];
    async function visit(name: string) {
      const directory = path.join(root, name);
      const existing = await inspect(directory);
      if (existing && !existing.info.isDirectory()) {
        const key = path.relative(output, directory);
        if (previous.get(key)?.target !== existing.stamp) {
          throw new Error(`Cannot replace unowned output with a directory: ${directory}`);
        }
        await unlink(directory);
      }
      if (!existing?.info.isDirectory()) await mkdir(directory, { recursive: true });
      for (const entry of await readdir(path.join(inputDirectory, name), { withFileTypes: true })) {
        const child = path.join(name, entry.name);
        if (entry.isDirectory()) await visit(child);
        else files.push(child);
      }
    }
    await visit("");
    await runWithConcurrency(files, 16, async (name) => {
      const source = path.join(inputDirectory, name);
      const target = path.join(root, name);
      const key = path.relative(output, target);
      const old = next.get(key) ?? previous.get(key);
      const [input, current] = await Promise.all([inspect(source), inspect(target)]);
      if (!input) throw new Error(`Copy input disappeared: ${source}`);
      if (old && old.source === input.stamp && old.target === current?.stamp) {
        next.set(key, old);
        return;
      }
      if (current?.info.isSymbolicLink()) await unlink(target);
      if (input.info.isFile()) await copyFile(source, target);
      else await cp(source, target, { force: true });
      const written = await inspect(target);
      if (!written) throw new Error(`Missing copied output: ${target}`);
      next.set(key, { source: input.stamp, target: written.stamp });
      changed = true;
    });
  }

  async function finish() {
    // A route or another plugin may have taken ownership of an old path.
    const removed = [...previous.keys()].filter((name) => !next.has(name));
    await runWithConcurrency(removed, 16, async (name) => {
      const target = path.resolve(output, name);
      if (path.relative(output, target) !== name || name.startsWith("..")) return;
      if ((await inspect(target))?.stamp === previous.get(name)!.target) await unlink(target);
    });
    if (changed || removed.length) record.set(next);
  }
  return { copy, finish };
}
