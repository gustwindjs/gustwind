import type { Utility } from "../../types.ts";
import type { Element } from "../types.ts";
import { parseBoundExpression } from "./parseBoundExpression.ts";
import { parseForeachExpression } from "./parseForeachExpression.ts";
import { isComponentTag } from "./astToHTMLShared.ts";

type Attribute = {
  key: string;
  literal?: unknown;
  expression?: Utility;
  alias?: string;
  leaf?: boolean;
};

type Template = {
  source: string;
  offset: number;
  attributes?: Attribute[];
  static?: boolean;
  escaped?: string;
  unescaped?: string;
};

// Only parser-owned nodes have plans. astToHTMLSync also accepts mutable
// caller-owned trees, which must reflect edits on every invocation.
const templates = new WeakMap<Element, Template>();

export function rememberTag(tag: Element, source: string, offset: number) {
  templates.set(tag, { source, offset });
}

export function templateFor(tag: Element) {
  return templates.get(tag);
}

export function isStatic(tag: Element, template: Template): boolean {
  if (template.static !== undefined) return template.static;
  // Avoid caching across registration changes or local/loop scopes.
  return template.static = !isComponentTag(tag.type, {}) && tag.type !== "noop" &&
    !Object.keys(tag.attributes ?? {}).some((key) =>
      key.startsWith("&") || key.startsWith("__") || key === "foreach"
    ) && tag.children.every((child) =>
      typeof child === "string" || isStatic(child, templates.get(child)!)
    );
}

function location(template: Template, name: string) {
  const { source, offset } = template;
  const index = source.indexOf(name, offset);
  const lines = source.slice(0, index < 0 ? offset : index).split("\n");
  return `line ${lines.length}, column ${lines.at(-1)!.length + 1}`;
}

export function attributesFor(tag: Element, template?: Template) {
  if (template?.attributes) return template.attributes;
  const attributes: Attribute[] = [];
  for (const [name, value] of Object.entries(tag.attributes ?? {})) {
    if (name.startsWith("__")) continue;
    if (!name.startsWith("&") || value === null) {
      attributes.push({ key: name, literal: value });
      continue;
    }
    try {
      const input = String(value);
      const loop = name === "&foreach" ? parseForeachExpression(input) : undefined;
      const expression = name === "&foreach" ? loop?.expression : parseBoundExpression(input);
      if (!expression) throw new SyntaxError(`Failed to parse ${input} for attribute ${name}!`);
      attributes.push({
        key: name.slice(1), expression, alias: loop?.alias,
        leaf: expression.parameters?.every((p) => typeof p === "string") ?? true,
      });
    } catch (cause) {
      if (!template) throw cause;
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new SyntaxError(`${message} (${name} on <${tag.type}> at ${location(template, name)})`, { cause });
    }
  }
  if (template) template.attributes = attributes;
  return attributes;
}
