import { cacheParser } from "./parseCache.ts";
import type { Utility } from "../../types.ts";

type ParseState = {
  ret: Utility | undefined;
  parents: Utility[];
  parent: Utility | undefined;
  parameterIndex: number;
  segment: string;
  captureEmpty: boolean;
  level: number;
};

const cachedParseExpression = cacheParser(parseExpression, 2048, 256 * 1024);

function parseExpression(s: string) {
  const state: ParseState = {
    ret: undefined,
    parents: [],
    parent: undefined,
    parameterIndex: 0,
    segment: "",
    captureEmpty: false,
    level: 0,
  };

  for (let i = 0; i < s.length; i++) {
    const character = s[i];
    if (character === "\n" || startNestedExpression(state, character)) continue;

    const captureSegment = consumeCharacter(state, character);

    if (captureSegment) {
      captureSegmentValue(state, s);
    }
  }

  return state.ret;
}

function startNestedExpression(state: ParseState, character: string) {
  if (character !== "(" || state.captureEmpty) {
    return false;
  }

  // Note that the implementation avoids recursion on purpose and parent
  // tracking is handled through references.
  const template = { utility: "", parameters: [] };

  state.parent?.parameters?.push(template);
  state.parent = template;
  state.parents.push(template);
  if (state.parents.length > 128) throw new SyntaxError("HTMLisp call nesting exceeds 128");
  state.parameterIndex = 0;
  state.level++;

  if (!state.ret) {
    state.ret = state.parents.at(-1);
  }

  return true;
}

function consumeCharacter(state: ParseState, character: string) {
  if (isExpressionEnd(state, character)) {
    state.level--;

    return true;
  }

  if (character === "'") {
    return consumeQuote(state);
  }

  if (isUnquotedSpace(state, character)) {
    return true;
  }

  state.segment += character;

  return false;
}

function isExpressionEnd(state: ParseState, character: string) {
  return character === ")" && !state.captureEmpty;
}

function isUnquotedSpace(state: ParseState, character: string) {
  return character === " " && !state.captureEmpty;
}

function consumeQuote(state: ParseState) {
  if (state.captureEmpty) {
    state.captureEmpty = false;

    return true;
  }

  state.captureEmpty = true;

  return false;
}

function captureSegmentValue(state: ParseState, source: string) {
  if (!state.parent) {
    throw new Error(`Missing parent at ${source}`);
  }

  if (state.parameterIndex === 0) {
    state.parent.utility = state.segment;
    state.parameterIndex++;
  } else if (state.segment.length > 0) {
    state.parent.parameters?.push(state.segment);
  }

  closeCompletedParent(state);
  state.segment = "";
}

function closeCompletedParent(state: ParseState) {
  if (state.parents.length - state.level > 0 && state.parents.length > 1) {
    state.parents.pop();
    state.parent = state.parents.at(-1);
  }
}

export { cachedParseExpression as parseExpression };
