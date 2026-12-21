import { parseAttributes } from "./parseAttributes.ts";
import { cacheParser } from "../../utilities/parseCache.ts";
import { rememberTag } from "../../utilities/template.ts";
import { characterGenerator } from "../characterGenerator.ts";
import type { CharacterGenerator } from "../types.ts";
import type { Element } from "../../types.ts";

const STATES = {
  IDLE: 0,
  PARSE_END_TAG: 1,
  PARSE_TAG_TYPE: 2,
  PARSE_TAG_ATTRIBUTES: 3,
  PARSE_CHILDREN: 4,
} as const;
type State = (typeof STATES)[keyof typeof STATES];
type ParseTagState = {
  state: State;
  currentTag: Element | null;
  capturedTags: (string | Element)[];
  content: string;
  depth: number;
  nesting: number;
};
type IdleTokenHandler = (
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
  isChild?: boolean,
) => boolean;
type TagStateParser = (
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
  isChild?: boolean,
) => boolean;
const tagStateParsers: Record<State, TagStateParser> = {
  [STATES.IDLE]: parseIdle,
  [STATES.PARSE_CHILDREN]: parseChildren,
  [STATES.PARSE_END_TAG]: parseEndTag,
  [STATES.PARSE_TAG_ATTRIBUTES]: parseTagAttributesState,
  [STATES.PARSE_TAG_TYPE]: parseTagTypeState,
};
const idleTokenHandlers: Record<string, IdleTokenHandler> = {
  "\n": () => false,
  "<": handleIdleTagOpening,
  "/": parseIdleSlash,
  ">": handleIdleTagEnd,
};
const TAG_TYPE_END_CHARACTERS = new Set([" ", "\t", "\r", "\n", "\f", "/", ">"]);

const cachedParseTag = cacheParser(
  (input) => parseTag(characterGenerator(input)),
  512,
  1024 * 1024,
);

function parseTag(
  getCharacter: CharacterGenerator,
  isChild?: boolean,
  nesting = 0,
): (Element | string)[] {
  if (nesting >= 128) throw new SyntaxError("HTMLisp element nesting exceeds 128");
  const parseState: ParseTagState = {
    state: STATES.IDLE,
    currentTag: null,
    capturedTags: [],
    content: "",
    depth: 0,
    nesting,
  };

  // A state may rewind one character between transitions. Scale the guard
  // with the input instead of silently truncating long text at 100k steps.
  const limit = 8 * (getCharacter.source.length + 1);
  for (let i = 0; i < limit; i++) {
    if (parseTagState(parseState, getCharacter, isChild)) {
      return getParseTagResult(parseState);
    }
  }
  throw new SyntaxError(`HTMLisp parser stalled at offset ${getCharacter.getIndex()}`);
}

function getParseTagResult(parseState: ParseTagState) {
  if (parseState.content.trim()) {
    return parseState.capturedTags.concat(parseState.content);
  }

  return parseState.capturedTags.length
    ? parseState.capturedTags
    : [parseState.content];
}

function parseTagState(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
  isChild?: boolean,
) {
  return tagStateParsers[parseState.state](parseState, getCharacter, isChild);
}

function parseTagAttributesState(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  parseTagAttributes(parseState, getCharacter);
  return false;
}

function parseIdle(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
  isChild?: boolean,
) {
  const c = getCharacter.next();

  if (c === null) {
    return true;
  }

  if (c === "<" && skipComment(getCharacter)) return false;

  const handler = idleTokenHandlers[c];

  return handler
    ? handler(parseState, getCharacter, isChild)
    : parseIdleContent(parseState, getCharacter, c);
}

function handleIdleTagOpening(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  parseTagOpening(parseState, getCharacter);

  return false;
}

function skipComment(cursor: CharacterGenerator) {
  const start = cursor.getIndex();
  if (!cursor.source.startsWith("!--", start)) return false;
  const end = cursor.source.indexOf("-->", start + 3);
  cursor.setIndex(end < 0 ? cursor.source.length : end + 3);
  return true;
}

function handleIdleTagEnd(parseState: ParseTagState, cursor: CharacterGenerator) {
  const type = parseState.currentTag?.type;
  if (type === "script" || type === "style") {
    const start = cursor.getIndex();
    const end = cursor.source.indexOf(`</${type}>`, start);
    if (end >= 0) {
      parseState.content = cursor.source.slice(start, end);
      cursor.setIndex(end);
    }
  }
  parseState.state = isChildlessTag(parseState.currentTag)
    ? STATES.IDLE
    : STATES.PARSE_CHILDREN;

  return false;
}

function parseIdleSlash(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
  isChild?: boolean,
) {
  parseState.depth--;

  if (parseState.depth === 0 && isChild) {
    return true;
  }

  getCharacter.next();

  return false;
}

function parseIdleContent(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
  c: string,
) {
  if (getCharacter.get() === ">" && parseState.currentTag) {
    parseState.depth--;
    parseState.currentTag.closesWith = c;
    return false;
  }

  getCharacter.previous();
  parseState.state = STATES.PARSE_CHILDREN;

  return false;
}

function parseTagOpening(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  if (getCharacter.get() === "/") {
    parseState.state = STATES.PARSE_END_TAG;

    return;
  }

  if (parseState.depth > 0) {
    getCharacter.previous();
    parseState.state = STATES.PARSE_CHILDREN;

    return;
  }

  parseState.state = STATES.PARSE_TAG_TYPE;
  parseState.depth++;

  if (parseState.content.trim()) {
    parseState.currentTag?.children.push(parseState.content);
  }

  parseState.content = "";
  parseState.currentTag = { type: "", attributes: {}, children: [] };
  rememberTag(parseState.currentTag, getCharacter.source, getCharacter.getIndex() - 1);
  parseState.capturedTags.push(parseState.currentTag);
}

function parseTagTypeState(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  if (!parseState.currentTag) {
    throw new Error("No tag to parse for tag type");
  }

  // <!DOCTYPE> case
  if (getCharacter.get() === "!") {
    parseState.depth--;
    parseState.currentTag.closesWith = "";
  }

  parseState.currentTag.type = parseTagType(getCharacter);
  parseState.state = STATES.PARSE_TAG_ATTRIBUTES;

  return getCharacter.get(1) === null;
}

function parseTagAttributes(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  if (!parseState.currentTag) {
    throw new Error("No tag to parse for attributes");
  }

  getCharacter.previous();
  parseState.currentTag.attributes = parseAttributes(getCharacter);
  parseState.state = STATES.IDLE;
}

function parseChildren(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  const c = getCharacter.next();

  if (c === "<") {
    if (skipComment(getCharacter)) return false;
    return parseChildOpening(parseState, getCharacter);
  }

  if (c) {
    const source = getCharacter.source;
    const start = getCharacter.getIndex() - 1;
    const next = source.indexOf("<", start);
    const end = next < 0 ? source.length : next;
    parseState.content += source.slice(start, end);
    getCharacter.setIndex(end);

    return false;
  }

  return true;
}

function parseChildOpening(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  const handledOpening = handleChildOpening(parseState, getCharacter);

  if (handledOpening) {
    return false;
  }

  if (getCharacter.get(1) === null) {
    return true;
  }

  parseState.capturedTags.push(parseState.content);
  parseState.content = "";
  getCharacter.previous();
  parseState.state = STATES.IDLE;

  return false;
}

function handleChildOpening(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  if (getCharacter.get() === "/") {
    parseState.state = STATES.PARSE_END_TAG;

    return true;
  }

  if (parseState.currentTag?.type) {
    parseNestedChild(parseState, getCharacter);
    parseState.state = STATES.IDLE;

    return true;
  }

  return false;
}

function parseNestedChild(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
) {
  if (isChildlessTag(parseState.currentTag)) {
    getCharacter.previous();

    return;
  }

  if (parseState.content.trim()) {
    parseState.currentTag?.children.push(parseState.content);
    parseState.content = "";
  }

  getCharacter.previous();

  if (parseState.currentTag) {
    for (const child of parseTag(getCharacter, true, parseState.nesting + 1)) {
      parseState.currentTag.children.push(child);
    }
  }
}

function parseEndTag(
  parseState: ParseTagState,
  getCharacter: CharacterGenerator,
  isChild?: boolean,
) {
  const c = getCharacter.next();

  if (c === ">") {
    return closeEndTag(parseState, isChild);
  }

  return c === null;
}

function closeEndTag(parseState: ParseTagState, isChild?: boolean) {
  parseState.depth--;

  if (parseState.content.trim()) {
    parseState.currentTag?.children.push(parseState.content);
  }

  parseState.content = "";
  parseState.currentTag = null;

  // Escape once the current element has been parsed but only if we are not at the root
  if (parseState.depth === 0 && isChild) {
    return true;
  }

  parseState.state = STATES.IDLE;

  return false;
}

function isChildlessTag(tag: Element | null) {
  return tag?.closesWith === "" || tag?.closesWith === "?";
}

function parseTagType(getCharacter: CharacterGenerator) {
  let tagType = "";

  let c = getCharacter.next();
  while (c) {
    if (isTagTypeEnd(c)) {
      return tagType;
    } else if (c !== "\n") {
      tagType += c;
    }

    c = getCharacter.next();
  }

  return tagType;
}

function isTagTypeEnd(c: string) {
  return TAG_TYPE_END_CHARACTERS.has(c);
}

export { cachedParseTag as parseTag };
