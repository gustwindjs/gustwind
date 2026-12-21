import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginOptions } from "../types.ts";
import { mapWithConcurrency } from "../utilities/concurrency.ts";
import type { IndexCache } from "./indexCache.ts";

type Bundle = { key: string; entries: string[]; files: [string, string][] };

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
  const snapshot = await index.snapshot<Bundle>("plugin-bundle:v1");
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
      // Other outputs may use the same content-addressed modules.
      await mapWithConcurrency(result.outputFiles, 8, async ({ path: file, contents }) => {
        const existing = await readFile(file).catch(() => undefined);
        if (existing?.equals(contents)) return;
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, contents);
          await rename(temporary, file);
        } finally {
          await rm(temporary, { force: true });
        }
      });
      const files = Object.keys(result.metafile.inputs).map((file) => path.resolve(cwd, file))
        .concat(result.outputFiles.map((file) => file.path));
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
