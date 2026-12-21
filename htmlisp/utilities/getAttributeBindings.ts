import type { Context, HtmlispRenderOptions } from "../types.ts";
import { renderAttributeValue } from "./runtime.ts";

function isDirective(key: string) {
  return key === "children" || key === "visibleIf" || key === "attrs";
}

function attribute(key: string, value: unknown, options?: HtmlispRenderOptions) {
  const rendered = renderAttributeValue(value, options);
  if (rendered === undefined) return "";
  return rendered === true ? ` ${key}` : ` ${key}="${rendered}"`;
}

export function getAttributeBindings(values: Context, options?: HtmlispRenderOptions) {
  let output = "";
  const extra = values.attrs;
  if (extra && typeof extra === "object") {
    for (const key of Object.keys(extra)) {
      if (isDirective(key) || !Object.hasOwn(values, key)) {
        if (!key || /[\u0000-\u0020"'`=<>/]/.test(key)) {
          throw new TypeError("Invalid dynamic attribute name");
        }
        output += attribute(key, (extra as Context)[key], options);
      }
    }
  }
  for (const key in values) {
    if (Object.hasOwn(values, key) && !isDirective(key)) {
      output += attribute(key, values[key], options);
    }
  }
  return output;
}
