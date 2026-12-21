import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import type { IndexFile } from "pagefind";
import type { LoadApi } from "../../types.ts";
import { fingerprint } from "../../utilities/buildCache.ts";
import { mapWithConcurrency } from "../../utilities/concurrency.ts";
import { generatedAssets } from "../../utilities/generatedAssets.ts";

type Metadata = { key: string; snapshot: string; outputs: [string, string][] };

async function stamp(file: string) {
  const info = await stat(file, { bigint: true });
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function safeName(name: string) {
  return typeof name === "string" && !!name && !path.isAbsolute(name) && !name.split(/[/\\]/).includes("..");
}

async function metadata(file: string): Promise<Metadata | undefined> {
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    if (Array.isArray(data.outputs) && data.outputs.length &&
      data.outputs.every(([name, value]: [string, string]) => safeName(name) && typeof value === "string") &&
      data.checksum === fingerprint(JSON.stringify([data.key, data.snapshot, data.outputs]))) return data;
  } catch {
    // Missing or damaged sidecar: recover from the checksummed snapshot.
  }
}

async function publish(file: string, data: Buffer | string) {
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Keep one complete snapshot per output, outside the published site.
export async function getCachedIndex(
  cwd: string,
  output: string,
  writeUiAssets: boolean,
  indexFile: NonNullable<LoadApi["indexFile"]>,
  generate: () => Promise<IndexFile[]>,
) {
  // Pagefind scans the directory, including HTML copied by other plugins.
  const { glob } = await import("tinyglobby");
  const paths = await glob("**/*.html", { cwd: output, dot: true, onlyFiles: true });
  const pages = await mapWithConcurrency(paths.sort(), 16, async (file) =>
    [file, await indexFile(path.join(output, file), "pagefind:html:v1", fingerprint)]
  );
  const manifest = new URL("../package.json", import.meta.resolve("pagefind"));
  const version = await indexFile(fileURLToPath(manifest), "pagefind:version:v1",
    (text) => JSON.parse(text).version);
  const key = fingerprint(JSON.stringify([version, writeUiAssets, pages]));
  const file = path.join(cwd, ".gustwind", "pagefind", fingerprint(output) + ".bin");
  const sidecar = file + ".json";
  const target = (name: string) => path.join(output, "pagefind", name);
  const previous = await metadata(sidecar);
  const intact = previous && previous.snapshot === await stamp(file).catch(() => undefined);
  const unchanged = new Set<string>();
  if (intact && previous.key === key) {
    const valid = await mapWithConcurrency(previous.outputs, 16, async ([name, old]) =>
      old === await stamp(target(name)).catch(() => undefined)
    );
    previous.outputs.forEach(([name, current], i) => {
      if (valid[i]) {
        unchanged.add(name);
        generatedAssets()?.retain(target(name), current);
      }
    });
    if (valid.every(Boolean)) return { files: [], recordOutputs: undefined };
  }
  // Record stamps only once the build has actually written the returned tasks.
  function record(names: string[]) {
    return async () => {
      const snapshot = await stamp(file);
      const outputs = await mapWithConcurrency(names, 16, async (name) => [name, await stamp(target(name))]);
      const checksum = fingerprint(JSON.stringify([key, snapshot, outputs]));
      await publish(sidecar, JSON.stringify({ key, snapshot, outputs, checksum }));
    };
  }
  const cached = intact && previous.key !== key ? undefined : await restore(file);
  if (cached?.key === key) {
    const changed = await mapWithConcurrency(cached.files, 16, async ({ path: name, content }) => {
      if (unchanged.has(name)) return false;
      const current = await readFile(target(name)).catch(() => undefined);
      if (!current?.equals(content)) return true;
      generatedAssets()?.retain(target(name), await stamp(target(name)));
      return false;
    });
    return {
      files: cached.files.filter((_, i) => changed[i]),
      recordOutputs: record(cached.files.map(({ path }) => path)),
    };
  }

  const files = await generate();
  const oldNames = cached?.files.map(({ path }) => path) ?? previous?.outputs.map(([name]) => name);
  if (oldNames && !generatedAssets()) {
    // Drop old content-addressed fragments, leaving unrelated files alone.
    const current = new Set(files.map(({ path }) => path));
    const removed = oldNames.filter((name) => !current.has(name));
    await mapWithConcurrency(removed, 16, (name) =>
      rm(path.join(output, "pagefind", name), { force: true })
    );
  }
  await mkdir(path.dirname(file), { recursive: true });
  const data = serialize({ key, files });
  await publish(file, Buffer.concat([checksum(data), data]));
  return { files, recordOutputs: record(files.map(({ path }) => path)) };
}

async function restore(file: string): Promise<{ key: string; files: IndexFile[] } | undefined> {
  try {
    const snapshot = await readFile(file);
    const data = snapshot.subarray(32);
    if (!checksum(data).equals(snapshot.subarray(0, 32))) return;
    const cached = deserialize(data);
    if (typeof cached.key === "string" && Array.isArray(cached.files) && cached.files.every(
      (entry: IndexFile) => entry.content instanceof Uint8Array && safeName(entry.path),
    )) return cached;
  } catch {
    // Missing or incompatible local snapshot. Recreate it from HTML.
  }
}

function checksum(data: Buffer) {
  return createHash("sha256").update(data).digest();
}
