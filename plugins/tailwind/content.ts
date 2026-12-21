import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { hashDependencyTasks } from "../../utilities/incrementalBuildCache.ts";
import type { LoadApi, Mode } from "../../types.ts";
import { mapWithConcurrency } from "../../utilities/concurrency.ts";
import { runWithTaskLog } from "../../utilities/taskLogContext.ts";

async function createTailwindCacheKey({
  cacheContent,
  load,
  cssPath,
  cwd,
  mode,
  setupPath,
}: {
  cacheContent?: boolean;
  load?: LoadApi;
  cssPath: string;
  cwd: string;
  mode: Mode;
  setupPath: string;
}) {
  const dependencyFingerprint = await hashDependencyTasks(cwd, [
      { type: "readTextFile", payload: { path: "package-lock.json", type: "dependencies" } },
      {
        type: "readTextFile",
        payload: {
          path: cssPath,
          type: "styles",
        },
      },
      {
        type: "loadModule",
        payload: {
          path: setupPath,
          type: "styleSetup",
        },
      },
    ]);
  if (!dependencyFingerprint) return null;
  // The resulting stylesheet name is the global page dependency.
  const { result: contentFingerprint } = await runWithTaskLog(() =>
    hashTailwindContent(cwd, setupPath, dependencyFingerprint, cacheContent ? load?.indexFile : undefined)
  );

  return dependencyFingerprint && contentFingerprint !== null
    ? createHash("sha256")
        .update(
          JSON.stringify({
            contentFingerprint,
            dependencyFingerprint,
            mode,
            version: 4,
          }),
        )
        .digest("hex")
    : null;
}

async function hashTailwindContent(
  cwd: string, setupPath: string, fingerprint: string, indexFile?: LoadApi["indexFile"],
) {
  const resolve = () => getTailwindContentConfig(cwd, setupPath);
  const contentConfig = indexFile
    ? await indexFile(setupPath, `tailwind:config:v1:${fingerprint}`, resolve)
    : await resolve();

  if (!contentConfig) {
    return null;
  }

  const { baseDirectory, patterns } = contentConfig;
  const hash = createHash("sha256");

  updateTailwindContentConfigHash(hash, cwd, baseDirectory, patterns);

  if (patterns.length === 0) {
    return hash.digest("hex");
  }

  const contentFiles = await findTailwindContentFiles(patterns, baseDirectory);

  if (!contentFiles) {
    return null;
  }

  await updateTailwindContentFilesHash(hash, cwd, contentFiles, indexFile);

  return hash.digest("hex");
}

function updateTailwindContentConfigHash(
  hash: ReturnType<typeof createHash>,
  cwd: string,
  baseDirectory: string,
  patterns: string[],
) {
  hash.update(path.relative(cwd, baseDirectory));
  hash.update("\n");
  hash.update(JSON.stringify(patterns));
  hash.update("\n");
}

async function findTailwindContentFiles(
  patterns: string[],
  baseDirectory: string,
) {
  try {
    // A single recursive extension list needs no glob engine. Fall back for
    // symlinks so traversal and cycle handling match the general case.
    const simple = patterns.length === 1 && /^\.\/\*\*\/\*\.\{([a-zA-Z0-9]+(?:,[a-zA-Z0-9]+)+)\}$/.exec(patterns[0]);
    if (simple) {
      const extensions = simple[1].split(",").map((extension) => "." + extension);
      const files: string[] = [];
      async function visit(directory: string): Promise<boolean> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) return false;
          if (entry.isDirectory()) {
            if (entry.name === "node_modules" || (entry.name === ".gustwind" && directory === baseDirectory)) continue;
            if (!await visit(path.join(directory, entry.name))) return false;
          } else if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
            files.push(path.join(directory, entry.name));
          }
        }
        return true;
      }
      if (await visit(baseDirectory)) return files;
    }
    const { glob } = await import("tinyglobby");
    return await glob(patterns, {
      absolute: true,
      cwd: baseDirectory,
      dot: true,
      ignore: ["**/node_modules/**", ".gustwind/**"],
      onlyFiles: true,
    });
  } catch {
    return null;
  }
}

async function updateTailwindContentFilesHash(
  hash: ReturnType<typeof createHash>,
  cwd: string,
  contentFiles: string[],
  indexFile?: LoadApi["indexFile"],
) {
  const files = [...new Set(contentFiles)].sort();
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const hashes = await mapWithConcurrency(files, 16, async (file) =>
    indexFile ? indexFile(file, "tailwind:sha256:v1", digest) : digest(await readFile(file, "utf8"))
  );
  for (const [i, filePath] of files.entries()) {
    hash.update(path.relative(cwd, filePath));
    hash.update("\n");
    hash.update(hashes[i]);
    hash.update("\n");
  }
}

async function getTailwindContentConfig(cwd: string, setupPath: string) {
  const setupModule = (await import(
    `${pathToFileURL(setupPath).href}?cache=${Date.now()}`
  )) as {
    default?: {
      content?: unknown;
    };
  };

  return extractTailwindContentConfig(
    setupModule.default?.content,
    cwd,
    setupPath,
  );
}

function extractTailwindContentConfig(
  content: unknown,
  cwd: string,
  setupPath: string,
): {
  baseDirectory: string;
  patterns: string[];
} | null {
  return tailwindContentConfigResolvers
    .find(({ matches }) => matches(content))
    ?.resolve(content, cwd, setupPath) ?? null;
}

const tailwindContentConfigResolvers = [
  {
    matches: (content: unknown) => content === undefined,
    resolve: (_content: unknown, cwd: string) => ({
      baseDirectory: cwd,
      patterns: [],
    }),
  },
  {
    matches: isTailwindContentString,
    resolve: (content: unknown, cwd: string) => ({
      baseDirectory: cwd,
      patterns: [content as string],
    }),
  },
  {
    matches: isTailwindContentArray,
    resolve: (content: unknown, cwd: string) =>
      createTailwindContentConfig(
        cwd,
        extractTailwindContentFiles(content as unknown[]),
      ),
  },
  {
    matches: isTailwindContentObject,
    resolve: (content: unknown, cwd: string, setupPath: string) =>
      extractTailwindContentObjectConfig(content as object, cwd, setupPath),
  },
] satisfies {
  matches: (content: unknown) => boolean;
  resolve: (
    content: unknown,
    cwd: string,
    setupPath: string,
  ) => { baseDirectory: string; patterns: string[] } | null;
}[];

function isTailwindContentString(content: unknown): content is string {
  return typeof content === "string";
}

function isTailwindContentArray(content: unknown): content is unknown[] {
  return Array.isArray(content);
}

function isTailwindContentObject(content: unknown): content is object {
  return Boolean(content && typeof content === "object");
}

function extractTailwindContentObjectConfig(
  content: object,
  cwd: string,
  setupPath: string,
) {
  if (!("files" in content)) {
    return { baseDirectory: cwd, patterns: [] };
  }

  const contentObject = content as { files?: unknown; relative?: unknown };
  const baseDirectory =
    contentObject.relative === true ? path.dirname(setupPath) : cwd;

  return createTailwindContentConfig(
    baseDirectory,
    extractTailwindContentPatterns(contentObject.files),
  );
}

function extractTailwindContentPatterns(files: unknown) {
  if (typeof files === "string") {
    return [files];
  }

  if (Array.isArray(files)) {
    return extractTailwindContentFiles(files);
  }

  return null;
}

function createTailwindContentConfig(
  baseDirectory: string,
  patterns: string[] | null,
) {
  return patterns ? { baseDirectory, patterns } : null;
}

function extractTailwindContentFiles(files: unknown[]) {
  const patterns: string[] = [];

  for (const file of files) {
    if (typeof file === "string") {
      patterns.push(file);
      continue;
    }

    if (!isRawTailwindContent(file)) {
      return null;
    }
  }

  return patterns;
}

function isRawTailwindContent(file: unknown) {
  return Boolean(
    file &&
      typeof file === "object" &&
      typeof (file as { raw?: unknown }).raw === "string",
  );
}

export { createTailwindCacheKey };
