import * as path from "node:path";
import { fingerprint } from "../../utilities/buildCache.ts";
import { cachedBinaryAsset } from "../../utilities/persistentAssetCache.ts";
import type { Context, MatchRoute, Plugin, Send, Tasks } from "../../types.ts";

const encoder = new TextEncoder();
const toRecord = (value: unknown) =>
  value && typeof value === "object"
    ? value as Record<string, unknown>
    : {};
const defaultSkipExtensions = [".html", ".xml"];

type OgPluginOptions = {
  layout: string;
  output?: string;
  skipExtensions?: string[];
};

const plugin: Plugin<OgPluginOptions> = {
  meta: {
    name: "gustwind-og-plugin",
    description: "${name} allows generating OpenGraph images for a website.",
    dependsOn: ["htmlisp-renderer-plugin", "gustwind-meta-plugin"],
  },
  init: async (
    {
      cwd,
      options: {
        layout,
        output = "og.png",
        skipExtensions = defaultSkipExtensions,
      },
      load,
      outputDirectory,
    },
  ) => {
    if (!layout) {
      throw new Error("gustwind-og-plugin requires a layout option");
    }

    const ogLayout = load.indexFile
      ? await load.indexFile(path.resolve(cwd, layout), "og:layout:v1", (source) => source)
      : await load.textFile(layout);
    const pending = new Map<string, Promise<Buffer>>();

    async function renderPng(svg: string) {
      const { default: sharp } = await import("sharp");
      const key = fingerprint(JSON.stringify(["png-v1", sharp.versions, svg]));
      const existing = pending.get(key);
      if (existing) return existing;
      const image = cachedBinaryAsset(cwd, "og", key, "og.png", () =>
        sharp(encoder.encode(svg)).png().toBuffer()
      ).finally(() => pending.delete(key));
      pending.set(key, image);
      return image;
    }

    return {
      beforeEachRender: async ({ url, matchRoute, context, send }) => {
        return await createOgImageTasks({
          context,
          layout: ogLayout,
          matchRoute,
          output,
          outputDirectory,
          renderPng,
          send,
          skipExtensions,
          url,
        });
      },
    };
  },
};

async function createOgImageTasks(
  {
    context,
    layout,
    matchRoute,
    output,
    outputDirectory,
    renderPng,
    send,
    skipExtensions,
    url,
  }: {
    context: Context;
    layout: string;
    matchRoute: MatchRoute;
    output: string;
    outputDirectory: string;
    renderPng: (svg: string) => Promise<Buffer>;
    send: Send;
    skipExtensions: string[];
    url: string;
  },
): Promise<Tasks> {
  if (!shouldRenderOg(url, skipExtensions)) {
    return [];
  }

  const svg = await renderOgSvg({ context, layout, matchRoute, send, url });
  const data = await renderPng(svg);

  return [{
    type: "writeFile",
    payload: {
      outputDirectory,
      file: getOgOutputPath(url, output),
      data,
    },
  }];
}

async function renderOgSvg(
  {
    context,
    layout,
    matchRoute,
    send,
    url,
  }: {
    context: Context;
    layout: string;
    matchRoute: MatchRoute;
    send: Send;
    url: string;
  },
) {
  const { htmlispToHTML } = await import("../../htmlisp/htmlispToHTML.ts");
  const meta = await loadOgMeta(send);
  const { components, componentUtilities, utilities } =
    await loadRendererContext(send, matchRoute, url);

  return await htmlispToHTML({
    htmlInput: layout,
    // @ts-expect-error It would be better to type this somehow but this will do
    components,
    // @ts-expect-error It would be better to type this somehow but this will do
    componentUtilities,
    // @ts-expect-error It would be better to type this somehow but this will do
    utilities,
    context: {
      ...context,
      meta: { ...meta, ...toRecord(context.meta) },
    },
  });
}

async function loadOgMeta(send: Send) {
  return toRecord(
    await send("gustwind-meta-plugin", {
      type: "getMeta",
      payload: undefined,
    }),
  );
}

async function loadRendererContext(
  send: Send,
  matchRoute: MatchRoute,
  url: string,
) {
  return toRecord(
    await send("htmlisp-renderer-plugin", {
      type: "getRenderContext",
      payload: { matchRoute, url },
    }),
  );
}

function shouldRenderOg(url: string, skipExtensions: string[]) {
  const normalizedUrl = url.replace(/\/+$/, "");

  return !skipExtensions.some((extension) =>
    normalizedUrl.endsWith(extension)
  );
}

function getOgOutputPath(url: string, output: string) {
  return path.posix.join(
    url.replace(/^\/+|\/+$/g, ""),
    output.replace(/^\/+/g, ""),
  );
}

export { plugin };
