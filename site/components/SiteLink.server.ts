import type { MatchRoute } from "../../types.ts";

function init({ matchRoute }: { matchRoute: MatchRoute }) {
  async function validateUrl(url: string) {
    if (!url) {
      return;
    }

    if (url.startsWith("http")) {
      return url;
    }

    const [urlRoot, anchor] = url.split("#");

    if (matchRoute.exists?.(urlRoot) ?? await matchRoute(urlRoot)) {
      return urlRoot === "/"
        ? url
        : `/${urlRoot}${anchor ? "#" + anchor : "/"}`;
    }

    throw new Error(
      `Failed to find matching url for "${url}"`,
    );
  }

  return { validateUrl };
}

export { init };
