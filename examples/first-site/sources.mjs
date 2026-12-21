import { marked } from "marked";

export function init({ load }) {
  return {
    // This example only renders Markdown written by the site author.
    async article() {
      return marked.parse(await load.textFile("article.md"));
    },
  };
}
