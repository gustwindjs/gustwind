import { parseExpressions } from "./parseExpressions.ts";
import { renderElement } from "./renderElement.ts";
import type {
  Components,
  Context,
  Element,
  HtmlispRenderOptions,
  HtmlispToHTMLParameters,
} from "../types.ts";
import type { Utilities } from "../../types.ts";
import { renderTextValue } from "./runtime.ts";
import {
  assertNamedSlots,
  createComponentProps,
  createForeachProps,
  createRenderComponentParameters,
  createRenderContext,
  getComponentOrThrow,
  getExpressionUtilities,
  getForeachItems,
  getSlotElements,
  isComponentTag,
  isHidden,
  literalRawText,
  type RenderContext,
  slotsToObject,
} from "./astToHTMLShared.ts";

// Currently this contains htmlisp syntax specific logic but technically
// that could be decoupled as well.
// TODO: Derive this type from HtmlispToHTMLParameters
async function astToHTML(
  ast: (string | Element)[],
  htmlispToHTML: (args: HtmlispToHTMLParameters) => unknown,
  context?: Context,
  props?: Context,
  initialLocal?: Context,
  utilities?: Utilities,
  componentUtilities?: Record<string, Utilities>,
  components?: Components,
  renderOptions?: HtmlispRenderOptions,
  // Helper for debugging
  parentAst?: (string | Element)[],
): Promise<string> {
  const renderContext = createRenderContext(
    ast,
    htmlispToHTML,
    context,
    props,
    utilities,
    componentUtilities,
    components,
    renderOptions,
    parentAst,
  );

  return (await Promise.all(
    ast.map((tag) => renderTag(tag, renderContext, initialLocal)),
  )).join("");
}

async function renderTag(
  tag: string | Element,
  renderContext: RenderContext,
  initialLocal?: Context,
) {
  if (typeof tag === "string") {
    return renderTextValue(tag, renderContext.renderOptions);
  }

  const renderState = await createTagRenderState(
    tag,
    renderContext,
    initialLocal,
  );

  return renderElementTag(renderState);
}

type TagRenderState = {
  tag: Element;
  renderContext: RenderContext;
  local: Context | undefined;
  parsedAttributes: Context;
  isComponent: Components | boolean | undefined;
};

async function createTagRenderState(
  tag: Element,
  renderContext: RenderContext,
  initialLocal?: Context,
): Promise<TagRenderState> {
  const isComponent = isComponentTag(tag.type, renderContext.components);
  let local = initialLocal;
  const parsedAttributes = await parseExpressions(
    tag.attributes,
    {
      context: renderContext.context || {},
      props: renderContext.props || {},
      local,
    },
    getExpressionUtilities(tag.type, isComponent, renderContext),
  );

  if (tag.type === "noop") {
    local = parsedAttributes;
  }

  return {
    tag,
    renderContext,
    local,
    parsedAttributes,
    isComponent,
  };
}

async function renderElementTag(renderState: TagRenderState) {
  const { tag, parsedAttributes, local, renderContext, isComponent } =
    renderState;

  if (isHidden(parsedAttributes)) {
    return "";
  }

  if (parsedAttributes.foreach) {
    return renderForeachElement(renderState);
  }

  const renderedChildren = renderChildren(tag, local, renderContext);

  if (isComponent) {
    return renderComponent(
      tag,
      parsedAttributes,
      await renderedChildren,
      local,
      renderContext,
    );
  }

  return renderElement(
    parsedAttributes,
    tag,
    await renderedChildren,
    renderContext.renderOptions,
  );
}

async function renderForeachElement(
  { tag, parsedAttributes, local, renderContext }: TagRenderState,
) {
  return renderElement(
    parsedAttributes,
    tag,
    await renderForeachChildren(tag, parsedAttributes, local, renderContext),
    renderContext.renderOptions,
  );
}

async function renderForeachChildren(
  tag: Element,
  parsedAttributes: Context,
  local: Context | undefined,
  renderContext: RenderContext,
) {
  const { items, alias } = getForeachItems(parsedAttributes);
  const literal = literalRawText(tag);
  if (literal !== undefined) return literal.repeat(items.length);

  return (await Promise.all(
    items.map((p) =>
      astToHTML(
        tag.children,
        renderContext.htmlispToHTML,
        renderContext.context,
        createForeachProps(renderContext.props, p, alias),
        local,
        renderContext.utilities,
        renderContext.componentUtilities,
        renderContext.components,
        renderContext.renderOptions,
        renderContext.ast,
      )
    ),
  )).join("");
}

function renderChildren(
  tag: Element,
  local: Context | undefined,
  renderContext: RenderContext,
) {
  return literalRawText(tag) ?? astToHTML(
    tag.children,
    renderContext.htmlispToHTML,
    renderContext.context,
    renderContext.props,
    local,
    renderContext.utilities,
    renderContext.componentUtilities,
    renderContext.components,
    renderContext.renderOptions,
    renderContext.ast,
  );
}

async function renderComponent(
  tag: Element,
  parsedAttributes: Context,
  componentChildren: string,
  local: Context | undefined,
  renderContext: RenderContext,
) {
  const startTime = globalThis.performance?.now?.() ?? Date.now();
  const foundComponent = getComponentOrThrow(tag, renderContext);

  const componentSlots = await slotsToProps(
    renderContext.ast,
    tag,
    renderContext.htmlispToHTML,
    renderContext.context,
    renderContext.props,
    local,
    renderContext.utilities,
    renderContext.componentUtilities,
    renderContext.components,
    renderContext.renderOptions,
    typeof foundComponent !== "function",
  );
  const componentProps = createComponentProps(
    tag,
    parsedAttributes,
    componentSlots,
    componentChildren,
    typeof foundComponent === "function",
    renderContext,
  );
  const renderedComponent = typeof foundComponent === "function"
    ? await foundComponent(componentProps)
    : foundComponent;

  const rendered = await renderContext.htmlispToHTML(createRenderComponentParameters(
    tag,
    renderedComponent,
    componentProps,
    renderContext,
  ));

  renderContext.renderOptions?.onComponentRender?.({
    componentName: tag.type,
    durationMs: (globalThis.performance?.now?.() ?? Date.now()) - startTime,
  });

  return rendered;
}

async function slotsToProps(
  ast: (string | Element)[],
  tag: Element,
  htmlispToHTML: (args: HtmlispToHTMLParameters) => unknown,
  context?: Context,
  props?: Context,
  local?: Context,
  utilities?: Utilities,
  componentUtilities?: Record<string, Utilities>,
  components?: Components,
  renderOptions?: HtmlispRenderOptions,
  wrapRenderedOutput?: boolean,
) {
  // @ts-expect-error Filter breaks the type here
  const slots: [string | null, string | null][] = await Promise.all(
    getSlotElements(tag).map(
      async (o) =>
        typeof o !== "string" &&
        [
          o.attributes?.name,
          await astToHTML(
            o.children,
            htmlispToHTML,
            context,
            props,
            local,
            utilities,
            componentUtilities,
            components,
            renderOptions,
            // Pass original ast to help with debugging
            ast,
          ),
        ],
    ).filter(Boolean),
  );

  assertNamedSlots(slots);

  return slotsToObject(slots, wrapRenderedOutput);
}

export { astToHTML };
