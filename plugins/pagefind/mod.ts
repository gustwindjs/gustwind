import * as path from "node:path";
import type * as pagefind from "pagefind";
import { getCachedIndex } from "./indexCache.ts";
import type { Mode, Plugin, Tasks } from "../../types.ts";

const optionalUiFiles = new Set([
  "pagefind-highlight.js",
  "pagefind-modular-ui.css",
  "pagefind-modular-ui.js",
  "pagefind-ui.css",
  "pagefind-ui.js",
]);

type PagefindPluginOptions = {
  indexInDev: boolean;
  writeUiAssets?: boolean;
};

const plugin: Plugin<PagefindPluginOptions> = {
  meta: {
    name: "gustwind-pagefind-plugin",
    description:
      "${name} implements side-wide search using PageFind underneath. Make sure to integrate the results with the <PageFind> component.",
  },
  async init(
    { cwd, load, options: { indexInDev, writeUiAssets = true }, outputDirectory, mode },
  ) {
    const developmentFiles = await getDevelopmentIndexFiles({
      cwd,
      indexInDev,
      mode,
      outputDirectory,
    });

    let recordOutputs: (() => Promise<void>) | undefined;
    async function indexOutput() {
      const directory = path.resolve(cwd, outputDirectory);
      const generate = async () => getEmittedFiles(
        await indexPagefindDirectory(cwd, outputDirectory), writeUiAssets,
      );
      if (!load.indexFile) return createPagefindWriteTasks(outputDirectory, await generate());
      const result = await getCachedIndex(cwd, directory, writeUiAssets, load.indexFile, generate);
      recordOutputs = result.recordOutputs;
      return createPagefindWriteTasks(outputDirectory, result.files);
    }

    return {
      sendMessages: async ({ send }) => {
        for (const { path: file } of getEmittedFiles(developmentFiles, writeUiAssets)) {
          // TODO: Scope this to router plugins using prefixing (router-)
          // This needs a change at plugins.ts logic
          await send("*", {
            type: "addDynamicRoute",
            payload: { path: "pagefind/" + file },
          });
        }
      },
      finishBuild: mode === "development" ? indexOutput : undefined,
      afterWrite: mode === "production" ? indexOutput : undefined,
      cleanUp: async () => { await recordOutputs?.(); },
    };
  },
};

async function getDevelopmentIndexFiles(
  {
    cwd,
    indexInDev,
    mode,
    outputDirectory,
  }: {
    cwd: string;
    indexInDev: boolean;
    mode: Mode;
    outputDirectory: string;
  },
) {
  // It is enough to generate an index once in development mode since it
  // doesn't have to be completely accurate.
  if (mode !== "development") {
    return [];
  }

  return indexInDev
    ? await indexPagefindDirectory(cwd, outputDirectory)
    : await indexEmptyPagefind();
}

function createPagefindWriteTasks(outputDirectory: string, files: pagefind.IndexFile[]): Tasks {
  return files.map(
    ({ path: file, content: data }) => ({
      type: "writeFile",
      payload: {
        outputDirectory,
        file: path.join("pagefind", file),
        data,
      },
    }),
  );
}

async function indexEmptyPagefind() {
  const index = await createPagefindIndex();
  try {
    return (await index.getFiles()).files;
  } finally {
    await index.deleteIndex();
  }
}

async function indexPagefindDirectory(cwd: string, outputDirectory: string) {
  const index = await createPagefindIndex();

  try {
    await index.addDirectory({ path: path.resolve(cwd, outputDirectory) });
    return (await index.getFiles()).files;
  } finally {
    await index.deleteIndex();
  }
}

async function createPagefindIndex() {
  const pagefind = await import("pagefind");
  const { index } = await pagefind.createIndex({});

  if (!index) {
    throw new Error("pagefind failed to create an index");
  }

  return index;
}

function getEmittedFiles(
  indexFiles: pagefind.IndexFile[],
  writeUiAssets: boolean,
) {
  return writeUiAssets
    ? indexFiles
    : indexFiles.filter(({ path: filePath }) => !optionalUiFiles.has(filePath));
}

export { plugin };
