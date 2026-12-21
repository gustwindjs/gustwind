import { isObject, isUndefined } from "../../utilities/functional.ts";
import type { RawHtml } from "../types.ts";
import { escapedByDefault } from "./defaults.ts";

// Shared by separately bundled entry points, but absent from JSON input.
const trusted = Symbol.for("htmlisp.raw");

function raw(value: unknown): RawHtml {
  if (isRawHtml(value)) {
    return value;
  }

  const result: RawHtml = {
    __htmlispRaw: true,
    value: value === null || isUndefined(value) ? "" : String(value),
  };
  Object.defineProperty(result, trusted, { value: true });
  return result;
}

function isRawHtml(value: unknown): value is RawHtml {
  if (!isObject(value)) {
    return false;
  }

  const candidate = value as Record<string, unknown>;

  return candidate.__htmlispRaw === true && typeof candidate.value === "string" &&
    (!escapedByDefault || Reflect.get(candidate, trusted) === true);
}

function unwrapRawHtml(value: unknown) {
  if (isRawHtml(value)) {
    return value.value;
  }

  return value === null || isUndefined(value) ? "" : String(value);
}

export { isRawHtml, raw, unwrapRawHtml };
