import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { deserialize, serialize } from "node:v8";
import type { IndexFile } from "pagefind";
import type { LoadApi } from "../../types.ts";
import { fingerprint } from "../../utilities/buildCache.ts";
import { mapWithConcurrency } from "../../utilities/concurrency.ts";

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
  const { version } = JSON.parse(await readFile(manifest, "utf8"));
  const key = fingerprint(JSON.stringify([version, writeUiAssets, pages]));
  const file = path.join(cwd, ".gustwind", "pagefind", fingerprint(output) + ".bin");
  const cached = await restore(file);
  if (cached?.key === key) {
    const changed = await mapWithConcurrency(cached.files, 16, async ({ path: name, content }) => {
      const current = await readFile(path.join(output, "pagefind", name)).catch(() => undefined);
      return !current?.equals(content);
    });
    return cached.files.filter((_, i) => changed[i]);
  }

  const files = await generate();
  if (cached) {
    // Drop old content-addressed fragments, leaving unrelated files alone.
    const current = new Set(files.map(({ path }) => path));
    const removed = cached.files.filter(({ path }) => !current.has(path));
    await mapWithConcurrency(removed, 16, ({ path: name }) =>
      rm(path.join(output, "pagefind", name), { force: true })
    );
  }
  const temporary = `${file}.${randomUUID()}`;
  await mkdir(path.dirname(file), { recursive: true });
  try {
    const data = serialize({ key, files });
    await writeFile(temporary, Buffer.concat([checksum(data), data]));
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return files;
}

async function restore(file: string): Promise<{ key: string; files: IndexFile[] } | undefined> {
  try {
    const snapshot = await readFile(file);
    const data = snapshot.subarray(32);
    if (!checksum(data).equals(snapshot.subarray(0, 32))) return;
    const cached = deserialize(data);
    if (typeof cached.key === "string" && Array.isArray(cached.files) && cached.files.every(
      (entry: IndexFile) => entry.content instanceof Uint8Array &&
        typeof entry.path === "string" && !path.isAbsolute(entry.path) &&
        !entry.path.split(/[/\\]/).includes(".."),
    )) return cached;
  } catch {
    // Missing or incompatible local snapshot. Recreate it from HTML.
  }
}

function checksum(data: Buffer) {
  return createHash("sha256").update(data).digest();
}
