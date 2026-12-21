import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { LoadApi } from "../types.ts";

// Import scanning and incremental fingerprinting share a build's source snapshot.
// Never share traversal state: it depends on the root and on cycles.
const sources = new AsyncLocalStorage<{
  localOnly: Set<string>;
  cache: Map<string, Promise<ReturnType<typeof describeModule>>>;
  indexFile?: LoadApi["indexFile"];
}>();

export function withModuleSources<T>(build: () => Promise<T>, indexFile?: LoadApi["indexFile"]) {
  return sources.run({ cache: new Map(), localOnly: new Set(), indexFile }, build);
}

export function localOnlyModules() {
  return sources.getStore()?.localOnly;
}

export function readModuleSource(path: string) {
  const cache = sources.getStore()?.cache;
  const existing = cache?.get(path);
  if (existing) return existing;
  const pending = parseModule(path);
  cache?.set(path, pending);
  return pending;
}

async function parseModule(path: string) {
  const index = sources.getStore()?.indexFile;
  return index
    ? index(path, "gustwind:module:v3", (source) => describeModule(source, path))
    : describeModule(await readFile(path, "utf8"), path);
}

function describeModule(source: string, path: string) {
  const specifiers = new Set<string>();
  const staticImportPattern =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\w{},*$]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicImportPattern = /import\(\s*["']([^"']+)["']\s*\)/g;

  const patterns = [staticImportPattern, dynamicImportPattern];
  if (path.endsWith(".cjs")) patterns.push(/\brequire\(\s*["']([^"']+)["']\s*\)/g);
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      // Entire type-only declarations are erased. Mixed declarations and
      // separate dynamic imports of the same path still count at runtime.
      if (pattern === staticImportPattern &&
        /^(?:import|export)\s+type\s+(?:[{*]|[\w$]+\s+from\b)/.test(match[0])) continue;
      if (match[1]) specifiers.add(match[1]);
    }
  }
  return { digest: createHash("sha256").update(source).digest("hex"), specifiers: [...specifiers] };
}
