import type { Context, Utilities, Utility } from "../../types.ts";
import {
  assertUtilities,
  getUtility,
  getUtilityParameters,
  isNestedUtilityParameter,
  isUtilityCall,
  shouldResolveObject,
  unwrapUtilityArguments,
} from "./applyUtilityShared.ts";

function applyUtilitySync<
  U extends Utility,
  US extends Utilities,
  C extends Context,
>(
  value: U | unknown,
  utilities: US,
  context: C,
): any {
  assertUtilities(utilities);

  if (!value) {
    return;
  }

  if (!isUtilityCall(value)) {
    return resolveNonUtilityValueSync(value, utilities, context);
  }

  const foundUtility = getUtility(utilities, value);
  const parameters = getUtilityParameters(value);

  const result = foundUtility.apply(
    context,
    parameters.every((parameter) => typeof parameter === "string")
      ? parameters
      : unwrapUtilityArguments(resolveUtilityParametersSync(value, utilities, context), value.utility),
  );
  assertSyncResult(result, "Utility", value.utility);
  return result;
}

function assertSyncResult(value: unknown, kind: string, name: string) {
  if (value != null && typeof (value as PromiseLike<unknown>).then === "function") {
    // The operation has already started. Observe its rejection even though the
    // synchronous caller gets a usage error immediately.
    void Promise.resolve(value).catch(() => {});
    throw new Error(`${kind} "${name}" returned a Promise in sync rendering`);
  }
}

export { applyUtilitySync, assertSyncResult };

function resolveNonUtilityValueSync(
  value: unknown,
  utilities: Utilities,
  context: Context,
) {
  if (!shouldResolveObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      applyUtilitySync(v, utilities, context),
    ]),
  );
}

function resolveUtilityParametersSync(
  value: Utility,
  utilities: Utilities,
  context: Context,
) {
  return getUtilityParameters(value).map((parameter) =>
    isNestedUtilityParameter(parameter)
      ? applyUtilitySync(parameter, utilities, context)
      : parameter
  );
}
