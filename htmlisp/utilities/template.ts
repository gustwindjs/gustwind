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
  path?: string[];
};

type Template = {
  source: string;
  offset: number;
  attributes?: Attribute[];
  static?: boolean;
  component?: boolean;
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
  template.component = isComponentTag(tag.type, {});
  return template.static = !template.component && tag.type !== "noop" &&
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

// Keep ordinary rendering permissive for existing incomplete templates.
// Explicit compilation can report unbalanced calls before a utility runs.
export function validateBindings(tag: Element) {
  const template = templateFor(tag)!;
  for (const [name, value] of Object.entries(tag.attributes ?? {})) {
    if (!name.startsWith("&") || typeof value !== "string") continue;
    let depth = 0;
    let quoted = false;
    for (const c of value) {
      if (c === "'") quoted = !quoted;
      if (quoted) continue;
      if (c === "(") depth++;
      if (c === ")" && --depth < 0) break;
    }
    if (depth || quoted) {
      const problem = quoted ? "Unclosed quote" : depth > 0 ? "Unclosed call" : "Unexpected )";
      throw new SyntaxError(`${problem} (${name} on <${tag.type}> at ${location(template, name)})`);
    }
  }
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
      const leaf = expression.parameters?.every((p) => typeof p === "string") ?? true;
      const params = expression.parameters ?? [];
      const path = leaf && expression.utility === "resolve" && params.length === 1
        ? params[0] as string
        : leaf && expression.utility === "get" && ["local", "props", "context"].includes(params[0] as string)
        ? params[1] as string | undefined
        : undefined;
      attributes.push({
        key: name.slice(1), expression, alias: loop?.alias,
        leaf, path: path?.includes(".") ? path.split(".") : undefined,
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
