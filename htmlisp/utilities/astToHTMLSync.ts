import { renderTree, type RenderArguments } from "./astToHTML.ts";

export function astToHTMLSync(...args: RenderArguments): string {
  return renderTree(true, ...args);
}
