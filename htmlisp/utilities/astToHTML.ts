import type { Context, Element, HtmlispRenderOptions } from "../types.ts";
import { parseExpressions } from "./parseExpressions.ts";
import { assertSyncResult } from "./applyUtilityShared.ts";
import { renderElement } from "./renderElement.ts";
import { renderTextValue } from "./runtime.ts";
import { escapedByDefault } from "./defaults.ts";
import { frame } from "./diagnostics.ts";
import { attributesFor, isStatic, templateFor } from "./template.ts";
import {
  assertNamedSlots, createComponentProps, createForeachProps,
  createRenderComponentParameters, createRenderContext, getComponentOrThrow,
  getExpressionUtilities, getForeachItems, getSlotElements, isComponentTag,
  isHidden, literalRawText, type RenderContext, slotsToObject,
} from "./astToHTMLShared.ts";

type Output = string | Promise<string>;
type Scope = RenderContext & { sync: boolean };
export type RenderArguments = [
  ast: RenderContext["ast"], render: RenderContext["htmlispToHTML"],
  context?: Context, props?: Context, local?: Context,
  utilities?: RenderContext["utilities"], componentUtilities?: RenderContext["componentUtilities"],
  components?: RenderContext["components"], options?: RenderContext["renderOptions"],
  parentAst?: RenderContext["ast"],
];

export function renderTree(sync: true, ...args: RenderArguments): string;
export function renderTree(sync: false, ...args: RenderArguments): Output;
export function renderTree(sync: boolean, ...args: RenderArguments): Output {
  const [ast, render, context, props, local, utilities, componentUtilities, components, options, parentAst] = args;
  const scope = createRenderContext(ast, render, context, props, utilities,
    componentUtilities, components, options, parentAst);
  return nodes({ ...scope, sync }, local);
}

// Keep synchronous runs allocation-light. Once an async sibling starts, all
// remaining siblings still run and Promise.all observes failures in order.
function join<T>(items: T[], sync: boolean, render: (item: T) => Output): Output {
  let text = "";
  let pending: Output[] | undefined;
  for (const item of items) {
    let output: Output;
    try {
      output = render(item);
    } catch (error) {
      if (sync) throw error;
      output = Promise.reject(error);
    }
    if (pending) pending.push(output);
    else if (typeof output === "string") text += output;
    else pending = [output];
  }
  return pending ? Promise.all(pending).then((parts) => text + parts.join("")) : text;
}

function nodes(scope: Scope, local?: Context): Output {
  if (scope.ast.length === 1) return renderTag(scope.ast[0], scope, local);
  return join(scope.ast, scope.sync, (tag) => renderTag(tag, scope, local));
}

function staticMarkup(tag: Element, options?: HtmlispRenderOptions): string {
  let children = literalRawText(tag);
  if (children === undefined) {
    children = "";
    for (const child of tag.children) {
      children += typeof child === "string"
        ? renderTextValue(child, options)
        : staticMarkup(child, options);
    }
  }
  return renderElement(tag.attributes ?? {}, tag, children, options);
}

function cachedMarkup(tag: Element, template: NonNullable<ReturnType<typeof templateFor>>, options?: HtmlispRenderOptions) {
  const key = (options?.escapeByDefault ?? escapedByDefault) ? "escaped" : "unescaped";
  return template[key] ??= staticMarkup(tag, options);
}

export function staticRoot(ast: RenderContext["ast"], options?: HtmlispRenderOptions) {
  if (ast.length !== 1) return;
  const tag = ast[0];
  if (typeof tag === "string") return renderTextValue(tag, options);
  const template = templateFor(tag);
  if (template && isStatic(tag, template)) return cachedMarkup(tag, template, options);
}

function renderTag(tag: string | Element, scope: Scope, local?: Context): Output {
  if (typeof tag === "string") return renderTextValue(tag, scope.renderOptions);
  const template = templateFor(tag);
  if (template && isStatic(tag, template)) {
    return cachedMarkup(tag, template, scope.renderOptions);
  }
  const component = template?.component ?? isComponentTag(tag.type, scope.components);
  try {
    const output = dynamicTag(tag, scope, local, component, template);
    if (typeof output === "string") return output;
    return output.catch((error) => frame(error, tag.type, template?.source, template?.offset));
  } catch (error) {
    return frame(error, tag.type, template?.source, template?.offset);
  }
}

function dynamicTag(
  tag: Element, scope: Scope, local: Context | undefined, component: boolean,
  template: ReturnType<typeof templateFor>,
): Output {
  const entries = attributesFor(tag, template);
  const attrs = entries.length ? parseExpressions(
    entries, { context: scope.context ?? {}, props: scope.props ?? {}, local },
    getExpressionUtilities(tag.type, component, scope), scope.sync,
  ) : {};
  return attrs instanceof Promise
    ? attrs.then((values) => element(tag, scope, local, values, component))
    : element(tag, scope, local, attrs, component);
}

function descend(scope: Scope, tag: Element, local?: Context, props = scope.props) {
  return nodes({ ...scope, parentAst: scope.ast, ast: tag.children, props }, local);
}

function element(
  tag: Element, scope: Scope, local: Context | undefined, attrs: Context, component: boolean,
): Output {
  if (isHidden(attrs)) return "";
  if (tag.type === "noop") local = attrs;
  const literal = literalRawText(tag);
  let children: Output;
  if (attrs.foreach) {
    const { items, alias } = getForeachItems(attrs);
    component = false;
    children = literal !== undefined ? literal.repeat(items.length)
      : join(items, scope.sync, (item) => descend(scope, tag, local, createForeachProps(scope.props, item, alias)));
  } else {
    children = literal ?? (tag.children.length ? descend(scope, tag, local) : "");
  }
  function finish(content: string) {
    return component ? renderComponent(tag, scope, local, attrs, content)
      : renderElement(attrs, tag, content, scope.renderOptions);
  }
  return typeof children === "string" ? finish(children) : children.then(finish);
}

function renderComponent(
  tag: Element, scope: Scope, local: Context | undefined, attrs: Context, children: string,
): Output {
  const measure = scope.renderOptions?.onComponentRender;
  const start = measure ? performance.now() : 0;
  const component = getComponentOrThrow(tag, scope);
  const slots = tag.children.length ? getSlotElements(tag) : [];
  const fromFunction = typeof component === "function";

  function render(values: string[]): Output {
    let slotProps = {};
    if (slots.length) {
      const pairs = slots.map((slot, i): [string, string] => [slot.attributes?.name as string, values[i]]);
      assertNamedSlots(pairs);
      slotProps = slotsToObject(pairs, !fromFunction);
    }
    const props = createComponentProps(tag, attrs, slotProps, children, fromFunction, scope);
    const input = typeof component === "function" ? component(props) : component;
    function done(output: string) {
      measure?.({ componentName: tag.type, durationMs: performance.now() - start });
      return output;
    }
    function nested(source: string) {
      const output = scope.htmlispToHTML(createRenderComponentParameters(tag, source, props, scope));
      if (scope.sync) {
        assertSyncResult(output, "Component", tag.type);
        return done(String(output ?? ""));
      }
      return Promise.resolve(output).then((result) => done(String(result ?? "")));
    }
    if (scope.sync) assertSyncResult(input, "Component", tag.type);
    return typeof input === "string" ? nested(input) : Promise.resolve(input).then(nested);
  }
  if (!slots.length) return render([]);
  if (scope.sync) return render(slots.map((slot) => descend(scope, slot, local) as string));
  return Promise.all(slots.map(async (slot) => descend(scope, slot, local))).then(render);
}
