import * as path from "node:path";
import type { Plugin } from "../../types.ts";

type Target = { inputPath: string; outputPath: string };
const plugin: Plugin<Target | { targets: Target[] }> = {
  meta: {
    name: "gustwind-copy-plugin",
    description:
      "${name} allows copying files from a given directory within the build output. This is useful for bringing for example image assets to a website.",
  },
  init(
    { cwd, options, load, outputDirectory },
  ) {
    const targets = "targets" in options ? options.targets : [options];
    return {
      sendMessages: async ({ send }) => {
        for (const { inputPath, outputPath } of targets) {
          const directory = path.join(cwd, inputPath);
          const files = await load.dir({ path: directory, extension: "", type: "copyAssets" });
          for (const file of files) {
            await send("*", {
              type: "addDynamicRoute",
              payload: { path: path.join(outputPath, path.relative(directory, file.path)) },
            });
          }
        }
      },
      finishBuild: () => targets.map(({ inputPath, outputPath }) => ({
        type: "copyFiles" as const,
        payload: {
          inputDirectory: path.join(cwd, inputPath),
          outputDirectory,
          outputPath,
        },
      })),
    };
  },
};

export { plugin };
