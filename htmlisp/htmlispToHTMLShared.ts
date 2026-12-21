import { isString } from "../utilities/functional.ts";
import { defaultUtilities } from "./defaultUtilities.ts";
import type { Context, HtmlispToHTMLParameters, Utilities } from "./types.ts";
import { isRawHtml, raw } from "./utilities/rawHtml.ts";
import { parseTag } from "./parsers/htmlisp/parseTag.ts";
import { templateTree } from "./utilities/templateEntities.ts";
import { renderTree, staticRoot, type RenderArguments } from "./utilities/astToHTML.ts";
import { RenderError } from "./utilities/diagnostics.ts";

function getHtmlInput({ htmlInput }: HtmlispToHTMLParameters) {
  if (!htmlInput) {
    throw new Error("convert - Missing html input");
  }

  if (!isString(htmlInput)) {
    throw new Error("convert - html input was not a string");
  }

  return htmlInput;
}

function startRender(utilities: Utilities | undefined, context?: Context) {
  utilities?._onRenderStart && utilities?._onRenderStart(context || {});
}

function endRender(utilities: Utilities | undefined, context?: Context) {
  utilities?._onRenderEnd && utilities?._onRenderEnd(context || {});
}

function createRenderUtilities(
  utilities: Utilities | undefined,
  render: (htmlInput: unknown) => unknown,
) {
  return {
    render,
    renderRaw: raw,
    ...defaultUtilities,
    ...utilities,
  };
}

type Input = string | ReturnType<typeof parseTag>;

function renderInput(
  input: Input, options: HtmlispToHTMLParameters, sync: boolean, depth: number, fresh: boolean,
) {
  if (depth > 64) throw new RenderError("HTMLisp template nesting exceeds 64");
  const { context, props, componentUtilities, components, renderOptions } = options;
  const ast = templateTree(typeof input === "string" ? parseTag(input) : input, renderOptions);
  const literal = staticRoot(ast, renderOptions);
  if (literal !== undefined) return literal;
  // Component parameters already contain a fresh, merged copy of the parent's
  // utilities and overrides. Avoid rebuilding the same registry twice.
  const utilities = depth && !fresh && options.utilities ? options.utilities : createRenderUtilities(options.utilities, (value) => {
    if (isRawHtml(value)) return value;
    if (!value) return raw("");
    const child = { ...options, htmlInput: String(value) };
    // A render call starts a new template with the original root options.
    return sync ? raw(renderParsedSync(getHtmlInput(child), child, depth + 1, true))
      : renderParsed(getHtmlInput(child), child, depth + 1, true).then(raw);
  });
  function nested(child: HtmlispToHTMLParameters) {
    const source = getHtmlInput(child);
    return sync ? renderParsedSync(source, child, depth + 1) : renderParsed(source, child, depth + 1);
  }
  const args: RenderArguments = [
    ast, nested,
    context, props, {}, utilities, componentUtilities, components ?? {}, renderOptions, [],
  ];
  return sync ? renderTree(true, ...args) : renderTree(false, ...args);
}

export function renderParsedSync(input: Input, options: HtmlispToHTMLParameters, depth = 0, fresh = false) {
  startRender(options.utilities, options.context);
  const result = renderInput(input, options, true, depth, fresh) as string;
  endRender(options.utilities, options.context);
  return result;
}

export async function renderParsed(input: Input, options: HtmlispToHTMLParameters, depth = 0, fresh = false) {
  startRender(options.utilities, options.context);
  const result = await renderInput(input, options, false, depth, fresh);
  endRender(options.utilities, options.context);
  return result;
}

export function htmlispToHTMLSync(options: HtmlispToHTMLParameters): string {
  return renderParsedSync(getHtmlInput(options), options);
}

export async function htmlispToHTML(options: HtmlispToHTMLParameters): Promise<string> {
  return renderParsed(getHtmlInput(options), options);
}

export { getHtmlInput };
