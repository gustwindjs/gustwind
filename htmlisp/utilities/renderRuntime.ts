import {
  get,
  isObject,
  isString,
  isUndefined,
} from "../../utilities/functional.ts";
import type { Context } from "../types.ts";
import type { HtmlispRenderOptions } from "../types.ts";
import { isRawHtml } from "./rawHtml.ts";
import { escapedByDefault } from "./defaults.ts";

function escapeHTML(value: string) {
  if (value.length > 32 && !/[&<>"']/.test(value)) return value;
  let start = 0;
  let output = "";
  for (let i = 0; i < value.length; i++) {
    let entity;
    switch (value.charCodeAt(i)) {
      case 38: entity = "&amp;"; break;
      case 60: entity = "&lt;"; break;
      case 62: entity = "&gt;"; break;
      case 34: entity = "&quot;"; break;
      case 39: entity = "&#39;"; break;
      default: continue;
    }
    output += value.slice(start, i) + entity;
    start = i + 1;
  }
  return start ? output + value.slice(start) : value;
}

function resolveScopedValue(
  scope: { context?: Context; props?: Context; local?: Context },
  key: string,
  defaultValue?: unknown,
) {
  return resolveSourceValue(scope.local, key) ??
    resolveSourceValue(scope.props, key) ??
    resolveSourceValue(scope.context, key) ??
    defaultValue;
}

function resolveSourceValue(source: Context | undefined, key: string) {
  return source && isObject(source) ? get(source, key) : undefined;
}

function renderTextValue(value: unknown, renderOptions?: HtmlispRenderOptions) {
  if (isEmptyRenderedValue(value)) {
    return "";
  }

  return renderEscapedValue(value, renderOptions);
}

function renderAttributeValue(
  value: unknown,
  renderOptions?: HtmlispRenderOptions,
) {
  if (isEmptyRenderedValue(value)) {
    return;
  }

  if (value === true) {
    return true;
  }

  return renderEscapedValue(value, renderOptions);
}

function isEmptyRenderedValue(value: unknown) {
  return value === false || value === null || isUndefined(value);
}

function renderEscapedValue(
  value: unknown,
  renderOptions?: HtmlispRenderOptions,
) {
  if (isRawHtml(value)) {
    return value.value;
  }

  const rendered = String(value);

  return (renderOptions?.escapeByDefault ?? escapedByDefault) ? escapeHTML(rendered) : rendered;
}

export {
  renderAttributeValue,
  renderTextValue,
  resolveScopedValue,
};
