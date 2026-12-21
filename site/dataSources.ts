import type getMarkdown from "./transforms/markdownSatteri.ts";
import { getMemo } from "../utilities/getMemo.ts";
import type { DataSourcesApi } from "../types.ts";

type MarkdownWithFrontmatter = {
  data: {
    slug: string;
    title: string;
    date: Date;
    keywords: string[];
  };
  content: string;
};

function memoize<T>(fn: (key: string) => Promise<T>) {
  const memo = getMemo(new Map<string, Promise<T>>());
  return (key: string) => memo(fn, key);
}

function init({ load, render, renderRaw, renderSync }: DataSourcesApi) {
  let transform: Promise<ReturnType<typeof getMarkdown>> | undefined;
  async function markdown(input: string) {
    transform ??= import("./transforms/markdownSatteri.ts").then(({ default: create }) =>
      create({ load, render, renderRaw, renderSync })
    );
    return (await transform)(input);
  }
  const cache = load.memoize ?? memoize;
  const readMarkdownFile = cache((path) => load.textFile(path));
  const parseHeadmatter = cache(readHeadmatter);
  const indexMetadata = cache(async (path) => {
    if (!load.indexFile) return (await parseHeadmatter(path)).data;
    return load.indexFile(path, "site:metadata:v2", async (text) =>
      (await parseFile(path, text)).data
    );
  });
  const renderMarkdown = cache(markdown);

  async function indexMarkdown(
    directory: string,
  ) {
    const files = await load.dir({
      path: directory,
      extension: ".md",
      type: "",
    });

    return Promise.all(
      files.map(async ({ path }) => ({ data: await indexMetadata(path), path })),
    );
  }

  async function processMarkdown(
    { path }: { path: string },
    o?: { parseHeadmatter: boolean; skipFirstLine: boolean },
  ) {
    if (o?.parseHeadmatter) {
      const headmatter = await parseHeadmatter(path);

      return { ...headmatter, ...(await parseMarkdown(headmatter.content)) };
    }

    // Markdown also parses toc but it's not needed for now
    return parseMarkdown(await readMarkdownFile(path), o);
  }

  async function readHeadmatter(
    path: string,
  ): Promise<MarkdownWithFrontmatter> {
    return parseFile(path, await readMarkdownFile(path));
  }

  async function parseFile(path: string, text: string): Promise<MarkdownWithFrontmatter> {
    const { default: matter } = await import("gray-matter");
    const parsedFile = matter(text);
    if (!Object.keys(parsedFile.data).length) {
      throw new Error(`path ${path} did not contain a headmatter`);
    }
    return {
      data: parsedFile.data as MarkdownWithFrontmatter["data"],
      content: parsedFile.content,
    };
  }

  function parseMarkdown(lines: string, o?: { skipFirstLine: boolean }) {
    const input = o?.skipFirstLine
      ? lines.split("\n").slice(1).join("\n")
      : lines;

    return renderMarkdown(input);
  }

  return { indexMarkdown, processMarkdown };
}

export { init };
