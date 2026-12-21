import type getMarkdown from "../transforms/markdownSatteri.ts";
import type { DataSourcesApi } from "../../types.ts";

function init({ load, render, renderRaw, renderSync }: DataSourcesApi) {
  let markdown: Promise<ReturnType<typeof getMarkdown>> | undefined;

  return {
    async processMarkdown(input: unknown) {
      markdown ??= import("../transforms/markdownSatteri.ts").then(({ default: create }) =>
        create({ load, render, renderRaw, renderSync })
      );
      const transform = await markdown;
      return renderRaw((await transform(input)).content);
    },
  };
}

export { init };
