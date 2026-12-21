import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";

// Import scanning and incremental fingerprinting share a build's source snapshot.
// Never share traversal state: it depends on the root and on cycles.
const sources = new AsyncLocalStorage<Map<string, ReturnType<typeof parseModule>>>();

export function withModuleSources<T>(build: () => Promise<T>) {
  return sources.run(new Map(), build);
}

export function readModuleSource(path: string) {
  const cache = sources.getStore();
  const existing = cache?.get(path);
  if (existing) return existing;
  const pending = parseModule(path);
  cache?.set(path, pending);
  return pending;
}

async function parseModule(path: string) {
  const source = await readFile(path, "utf8");
  const specifiers = new Set<string>();
  const staticImportPattern =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\w{},*$]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicImportPattern = /import\(\s*["']([^"']+)["']\s*\)/g;

  for (const pattern of [staticImportPattern, dynamicImportPattern]) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) specifiers.add(match[1]);
    }
  }
  return { source, specifiers: [...specifiers] };
}
