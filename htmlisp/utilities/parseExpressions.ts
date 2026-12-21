import type { Context, Utilities } from "../../types.ts";
import { assertSyncResult, getUtility, unwrapUtilityArguments } from "./applyUtilityShared.ts";
import type { attributesFor, Call } from "./template.ts";
import { getNestedValue, isObject } from "../../utilities/functional.ts";
import { getUtility as builtinGet, resolve } from "../defaultUtilityFunctions.ts";

type Attributes = ReturnType<typeof attributesFor>;

function read(source: unknown, path: string[]) {
  return isObject(source) ? getNestedValue(source, path) : undefined;
}

function isAsync(value: unknown) {
  return value != null && typeof (value as PromiseLike<unknown>).then === "function";
}

function evaluate(call: Call, context: Context, utilities: Utilities, sync: boolean): unknown {
  const fn = getUtility(utilities, call);
  const { path, scope, parameters } = call;
  let result;
  if (path && !scope && fn === resolve) {
    result = read(context.local, path) ?? read(context.props, path) ?? read(context.context, path);
  } else if (path && scope && fn === builtinGet && isObject(context[scope])) {
    result = getNestedValue(context[scope], path, parameters[2]);
  } else if (call.leaf) {
    result = fn.apply(context, parameters);
  } else {
    let pending = false;
    const args = parameters.map((arg) => {
      if (typeof arg === "string") return arg;
      try {
        const value = evaluate(arg, context, utilities, sync);
        if (!sync && isAsync(value)) pending = true;
        return value;
      } catch (error) {
        if (sync) throw error;
        pending = true;
        return Promise.reject(error);
      }
    });
    if (pending) {
      return Promise.all(args).then((values) => fn.apply(context, unwrapUtilityArguments(values, call.utility)));
    }
    result = fn.apply(context, unwrapUtilityArguments(args, call.utility));
  }
  if (sync) assertSyncResult(result, "Utility", call.utility);
  return result;
}

function assign(result: Context, entry: Attributes[number], value: unknown) {
  const { key } = entry;
  if (value === undefined && key !== "visibleIf") return;
  const output = entry.expression && key === "foreach" ? { items: value, alias: entry.alias } : value;
  // Match Object.fromEntries even for a bound &__proto__ attribute.
  if (key === "__proto__") {
    Object.defineProperty(result, key, { value: output, enumerable: true, configurable: true, writable: true });
  } else {
    result[key] = output;
  }
}

export function parseExpressions(
  entries: Attributes,
  context: Context,
  utilities: Utilities,
  sync: boolean,
): Context | Promise<Context> {
  const result: Context = {};
  let pending: unknown[] | undefined;
  let first = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const call = entry.expression;
    let value = entry.literal;
    if (call) {
      try {
        value = evaluate(call, context, utilities, sync);
        if (!sync && !pending && isAsync(value)) {
          pending = [];
          first = i;
        }
      } catch (error) {
        if (sync) throw error;
        if (!pending) {
          pending = [];
          first = i;
        }
        value = Promise.reject(error);
      }
    }
    if (pending) pending.push(value);
    else assign(result, entry, value);
  }
  if (!pending) return result;
  // Start all bindings together but commit their values in source order.
  return Promise.all(pending).then((values) => {
    for (let i = 0; i < values.length; i++) assign(result, entries[first + i], values[i]);
    return result;
  });
}
