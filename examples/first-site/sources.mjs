import { marked } from "marked";
import { raw } from "gustwind/htmlisp";

export function init({ load }) {
  return {
    // This example only renders Markdown written by the site author.
    async article() {
      return raw(await marked.parse(await load.textFile("article.md")));
    },
  };
}
