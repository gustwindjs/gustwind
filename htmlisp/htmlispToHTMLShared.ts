import { isString } from "../utilities/functional.ts";
import { defaultUtilities } from "./defaultUtilities.ts";
import type { Context, HtmlispToHTMLParameters, Utilities } from "./types.ts";
import { isRawHtml, raw } from "./utilities/rawHtml.ts";
import { parseTag } from "./parsers/htmlisp/parseTag.ts";
import { templateTree } from "./utilities/templateEntities.ts";
import { renderTree, type RenderArguments } from "./utilities/astToHTML.ts";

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

function argumentsFor(input: Input, options: HtmlispToHTMLParameters, sync: boolean): RenderArguments {
  const { context, props, componentUtilities, components, renderOptions } = options;
  const ast = typeof input === "string" ? parseTag(input) : input;
  const utilities = createRenderUtilities(options.utilities, (value) => {
    if (isRawHtml(value)) return value;
    if (!value) return raw("");
    const child = { ...options, htmlInput: String(value) };
    return sync ? raw(htmlispToHTMLSync(child)) : htmlispToHTML(child).then(raw);
  });
  return [
    templateTree(ast, renderOptions), sync ? htmlispToHTMLSync : htmlispToHTML,
    context, props, {}, utilities, componentUtilities, components ?? {}, renderOptions, [],
  ];
}

export function renderParsedSync(input: Input, options: HtmlispToHTMLParameters) {
  startRender(options.utilities, options.context);
  const result = renderTree(true, ...argumentsFor(input, options, true));
  endRender(options.utilities, options.context);
  return result;
}

export async function renderParsed(input: Input, options: HtmlispToHTMLParameters) {
  startRender(options.utilities, options.context);
  const result = await renderTree(false, ...argumentsFor(input, options, false));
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
