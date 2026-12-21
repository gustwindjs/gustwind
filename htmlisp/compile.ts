import { getHtmlInput, renderParsed, renderParsedSync } from "./htmlispToHTMLShared.ts";
import { parseTag } from "./parsers/htmlisp/parseTag.ts";
import { validateMarkup } from "./parsers/htmlisp/validate.ts";
import { attributesFor, templateFor, validateBindings } from "./utilities/template.ts";
import type { Element, HtmlispToHTMLParameters } from "./types.ts";

type Options = Omit<HtmlispToHTMLParameters, "htmlInput">;

function prepare(nodes: (Element | string)[]) {
  for (const tag of nodes) {
    if (typeof tag === "string") continue;
    validateBindings(tag);
    attributesFor(tag, templateFor(tag));
    prepare(tag.children);
  }
}

// Hold the parsed tree independently of cache eviction. Context, hooks and
// component registrations always belong to an individual invocation.
export function compile(template: string) {
  const input = getHtmlInput({ htmlInput: template });
  validateMarkup(input);
  const ast = parseTag(input);
  prepare(ast);
  return {
    render: (options: Options = {}) => renderParsed(ast, options),
    renderSync: (options: Options = {}) => renderParsedSync(ast, options),
  };
}
