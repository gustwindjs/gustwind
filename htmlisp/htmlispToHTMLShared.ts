import { isString } from "../utilities/functional.ts";
import { defaultUtilities } from "./defaultUtilities.ts";
import type { Context, HtmlispToHTMLParameters, Utilities } from "./types.ts";
import { isRawHtml, raw } from "./utilities/rawHtml.ts";
import { parseTag } from "./parsers/htmlisp/parseTag.ts";
import { templateTree } from "./utilities/templateEntities.ts";
import { renderTree, staticRoot, type RenderArguments } from "./utilities/astToHTML.ts";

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
  input: Input, options: HtmlispToHTMLParameters, sync: boolean, inherited?: Utilities,
) {
  const { context, props, componentUtilities, components, renderOptions } = options;
  const ast = templateTree(typeof input === "string" ? parseTag(input) : input, renderOptions);
  const literal = staticRoot(ast, renderOptions);
  if (literal !== undefined) return literal;
  // Component parameters already contain a fresh, merged copy of the parent's
  // utilities and overrides. Avoid rebuilding the same registry twice.
  const utilities = inherited ?? createRenderUtilities(options.utilities, (value) => {
    if (isRawHtml(value)) return value;
    if (!value) return raw("");
    const child = { ...options, htmlInput: String(value) };
    return sync ? raw(htmlispToHTMLSync(child)) : htmlispToHTML(child).then(raw);
  });
  const args: RenderArguments = [
    ast, sync ? nestedSync : nested,
    context, props, {}, utilities, componentUtilities, components ?? {}, renderOptions, [],
  ];
  return sync ? renderTree(true, ...args) : renderTree(false, ...args);
}

function nestedSync(options: HtmlispToHTMLParameters) {
  return renderParsedSync(getHtmlInput(options), options, options.utilities);
}

function nested(options: HtmlispToHTMLParameters) {
  return renderParsed(getHtmlInput(options), options, options.utilities);
}

export function renderParsedSync(input: Input, options: HtmlispToHTMLParameters, inherited?: Utilities) {
  startRender(options.utilities, options.context);
  const result = renderInput(input, options, true, inherited) as string;
  endRender(options.utilities, options.context);
  return result;
}

export async function renderParsed(input: Input, options: HtmlispToHTMLParameters, inherited?: Utilities) {
  startRender(options.utilities, options.context);
  const result = await renderInput(input, options, false, inherited);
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
