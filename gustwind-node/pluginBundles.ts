import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginOptions } from "../types.ts";
import { mapWithConcurrency } from "../utilities/concurrency.ts";
import type { IndexCache } from "./indexCache.ts";
import { acquireBuildLock } from "./buildOutput.ts";

type Bundle = { key: string; entries: string[]; files: [string, string][] };
type Owner = { output: string; files: string[] };

async function replace(file: string, contents: Uint8Array | string) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Output locks are independent. Serialize only publication and collection of
// shared chunks; a warm build's ownership remains registered while it runs.
async function lockBundles(directory: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await acquireBuildLock(directory);
    } catch (error) {
      if (attempt >= 100 || !error.message.startsWith("Another Gustwind build")) throw error;
      await delay(20);
    }
  }
}

async function publishBundles(
  directory: string, index: IndexCache, files: { path: string; contents: Uint8Array }[],
) {
  const unlock = await lockBundles(directory);
  try {
    const registry = path.join(directory, ".gustwind");
    const receipt = path.join(registry, `${index.id}.json`);
    const candidates = new Set<string>();
    const live = new Set(files.map((item) => path.basename(item.path)));
    const expired: string[] = [];
    for (const name of await readdir(registry)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(registry, name);
      const owner: Owner = JSON.parse(await readFile(file, "utf8"));
      const active = file !== receipt && await stat(owner.output).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!active && file !== receipt) expired.push(file);
      for (const entry of owner.files) (active ? live : candidates).add(entry);
    }
    await mapWithConcurrency(files, 8, async ({ path: file, contents }) => {
      const existing = await readFile(file).catch(() => undefined);
      if (!existing?.equals(contents)) await replace(file, contents);
    });
    if (files.length) {
      await replace(receipt, JSON.stringify({
        output: index.output, files: files.map((item) => path.basename(item.path)),
      } satisfies Owner));
    } else expired.push(receipt);
    for (const file of expired) await rm(file, { force: true });
    await mapWithConcurrency([...candidates], 8, async (file) => {
      if (!live.has(file) && path.basename(file) === file && /-[A-Z0-9]{8}\.mjs$/.test(file)) {
        await rm(path.join(directory, file), { force: true });
      }
    });
    return receipt;
  } finally {
    await unlock();
  }
}

export async function releasePluginBundles(cwd: string, index: IndexCache) {
  await publishBundles(path.resolve(cwd, ".gustwind/plugins"), index, []);
}

async function stamp(file: string) {
  const info = await stat(file, { bigint: true });
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export async function preparePluginBundles(
  cwd: string, definitions: PluginOptions[], key: string, index: IndexCache,
): Promise<PluginOptions[]> {
  if (!definitions.length || definitions.some(({ path: file }) =>
    !file || /^(https?|file):/.test(file) || path.relative(cwd, path.resolve(cwd, file)).startsWith("..")
  )) return definitions;
  const snapshot = await index.snapshot<Bundle>("plugin-bundle:v2");
  let bundle = snapshot.value;
  if (bundle?.key !== key || !(await mapWithConcurrency(bundle.files, 16, async ([file, old]) =>
    old === await stamp(file).catch(() => undefined)
  )).every(Boolean)) {
    const { build, stop } = await import("esbuild");
    const outdir = path.resolve(cwd, ".gustwind/plugins");
    const inputs = definitions.map(({ path: file }) => path.resolve(cwd, file));
    try {
      const result = await build({
        absWorkingDir: path.resolve(cwd), platform: "node", target: "node24",
        entryPoints: [...new Set(inputs)].map((file, i) => ({ in: file, out: `plugin-${i}` })),
        bundle: true, splitting: true, format: "esm", packages: "external",
        outdir, outExtension: { ".js": ".mjs" }, entryNames: "[name]-[hash]",
        metafile: true, write: false, logLevel: "silent",
      });
      const entries = new Map<string, string>();
      for (const [file, output] of Object.entries(result.metafile.outputs)) {
        if (output.imports.some((item) => /^https?:/.test(item.path))) return definitions;
        if (output.entryPoint) entries.set(path.resolve(cwd, output.entryPoint), path.resolve(cwd, file));
      }
      if (inputs.some((file) => !entries.has(file))) return definitions;
      await mkdir(outdir, { recursive: true });
      const receipt = await publishBundles(outdir, index, result.outputFiles);
      const files = Object.keys(result.metafile.inputs).map((file) => path.resolve(cwd, file))
        .concat(result.outputFiles.map((file) => file.path), receipt);
      bundle = {
        key, entries: inputs.map((file) => entries.get(file)!),
        files: await mapWithConcurrency(files, 16, async (file) => [file, await stamp(file)]),
      };
      snapshot.set(bundle);
    } catch (error) {
      console.warn("Plugin bundling failed; loading source modules:", error.message);
      return definitions;
    } finally {
      await stop();
    }
  }
  return definitions.map((definition, i) => ({
    path: bundle.entries[i], options: definition.options, parallelInit: definition.parallelInit,
    module: undefined as never,
  }));
}
