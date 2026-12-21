import type { Context, Utilities } from "../../types.ts";
import { applyUtility } from "./applyUtility.ts";
import { applyUtilitySync, assertSyncResult } from "./applyUtilitySync.ts";
import { getUtility } from "./applyUtilityShared.ts";
import type { attributesFor } from "./template.ts";
import { getNestedValue, isObject } from "../../utilities/functional.ts";
import { getUtility as builtinGet, resolve } from "../defaultUtilityFunctions.ts";

type Attributes = ReturnType<typeof attributesFor>;

function read(source: unknown, path: string[]) {
  return isObject(source) ? getNestedValue(source, path) : undefined;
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
        if (entry.leaf) {
          const fn = getUtility(utilities, call);
          if (entry.path && call.utility === "resolve" && fn === resolve) {
            value = read(context.local, entry.path) ??
              read(context.props, entry.path) ??
              read(context.context, entry.path);
          } else if (entry.path && call.utility === "get" && fn === builtinGet && isObject(context[call.parameters![0] as string])) {
            value = getNestedValue(context[call.parameters![0] as string], entry.path, call.parameters![2]);
          } else {
            value = fn.apply(context, call.parameters ?? []);
          }
          if (sync) assertSyncResult(value, "Utility", call.utility);
        } else {
          value = sync ? applyUtilitySync(call, utilities, context) : applyUtility(call, utilities, context);
        }
        if (!sync && !pending && value != null && typeof (value as PromiseLike<unknown>).then === "function") {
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
