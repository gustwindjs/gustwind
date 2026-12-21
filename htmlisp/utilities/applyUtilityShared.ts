import { isObject } from "../../utilities/functional.ts";
import type { Utilities, Utility } from "../../types.ts";
import { isRawHtml, unwrapRawHtml } from "./rawHtml.ts";
import { RenderError } from "./diagnostics.ts";

export function assertSyncResult(value: unknown, kind: string, name: string) {
  if (value != null && typeof (value as PromiseLike<unknown>).then === "function") {
    // Observe rejections even though the sync caller gets a usage error.
    void Promise.resolve(value).catch(() => {});
    throw new RenderError(`${kind} "${name}" returned a Promise in sync rendering`);
  }
}

function assertUtilities(utilities: Utilities) {
  if (!utilities) {
    throw new Error("applyUtility - No utilities were provided");
  }
}

function isUtilityCall(value: unknown): value is Utility {
  return typeof (value as Partial<Utility> | undefined)?.utility === "string";
}

function shouldResolveObject(value: unknown) {
  return isObject(value) && !(value instanceof Date) && !isRawHtml(value);
}

function getUtility(utilities: Utilities, value: Utility) {
  const foundUtility = utilities[value.utility];

  if (!Object.hasOwn(utilities, value.utility) || typeof foundUtility !== "function") {
    throw new RenderError(`applyUtility - Matching utility was not found: "${value.utility}"`);
  }

  return foundUtility as (
    this: unknown,
    ...args: unknown[]
  ) => unknown;
}

function getUtilityParameters(value: Utility) {
  return Array.isArray(value.parameters) ? value.parameters : [];
}

function isNestedUtilityParameter(value: unknown): value is Utility {
  return isUtilityCall(value) && Array.isArray(value.parameters);
}

function unwrapUtilityArguments(parameters: unknown[], utility: string) {
  return parameters.map((parameter) =>
    unwrapRawHtmlArgument(parameter, utility)
  );
}

function unwrapRawHtmlArgument(value: unknown, utility: string) {
  return utility === "render"
    ? value
    : isRawHtml(value)
    ? unwrapRawHtml(value)
    : value;
}

export {
  assertUtilities,
  getUtility,
  getUtilityParameters,
  isNestedUtilityParameter,
  isUtilityCall,
  shouldResolveObject,
  unwrapUtilityArguments,
};
