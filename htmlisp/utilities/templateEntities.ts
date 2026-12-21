import { decodeHTMLStrict } from "entities/decode";
import type { Element, HtmlispRenderOptions } from "../types.ts";
import { escapedByDefault } from "./defaults.ts";
import { rememberTag, templateFor } from "./template.ts";

type Tree = (Element | string)[];
const decoded = new WeakMap<Tree, Tree>();

function decode(nodes: Tree, rawText = false): Tree {
  return nodes.map((node) => {
    if (typeof node === "string") return rawText ? node : decodeHTMLStrict(node);
    const attributes = { ...node.attributes };
    for (const [name, value] of Object.entries(attributes)) {
      if (!name.startsWith("&") && typeof value === "string") {
        attributes[name] = decodeHTMLStrict(value);
      }
    }
    const children = decode(node.children, node.type === "script" || node.type === "style");
    const copy = { ...node, attributes, children };
    const template = templateFor(node)!;
    rememberTag(copy, template.source, template.offset);
    return copy;
  });
}

// Decode after parsing so character references cannot introduce new syntax.
// Only template literals participate; bound values always follow normal escaping.
export function templateTree(ast: Tree, options?: HtmlispRenderOptions) {
  if (!options?.decodeTemplateEntities || !(options.escapeByDefault ?? escapedByDefault)) return ast;
  let tree = decoded.get(ast);
  if (!tree) {
    tree = decode(ast);
    decoded.set(ast, tree);
  }
  return tree;
}
