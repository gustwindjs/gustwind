import type { CharacterGenerator } from "../types.ts";

const STATES = {
  FIND_ATTRIBUTE_NAME: 0,
  FIND_EQUALS: 1,
  PARSE_ATTRIBUTE_NAME: 2,
  PARSE_ATTRIBUTE_VALUE: 3,
} as const;
type State = (typeof STATES)[keyof typeof STATES];
type ParseAttributeState = {
  state: State;
  attributeName: string;
  attributeValue: string | boolean | null;
};
type AttributeValueState = {
  singleQuotesFound: number;
  doubleQuotesFound: number;
  backtickQuotesFound: number;
  attributeValue: string;
};
type AttributeStateParser = (
  parseState: ParseAttributeState,
  getCharacter: CharacterGenerator,
) => boolean;
const SPACE = new Set([" ", "\t", "\r", "\n", "\f"]);
const ATTRIBUTE_NAME_END_CHARACTERS = new Set(["/", "<", ">", "=", "?", ...SPACE]);
const attributeStateParsers: Record<State, AttributeStateParser> = {
  [STATES.FIND_ATTRIBUTE_NAME]: findAttributeNameState,
  [STATES.FIND_EQUALS]: findEquals,
  [STATES.PARSE_ATTRIBUTE_NAME]: parseAttributeNameState,
  [STATES.PARSE_ATTRIBUTE_VALUE]: parseAttributeValueState,
};

function parseAttribute(
  getCharacter: CharacterGenerator,
): [string, string | boolean | null] {
  const parseState: ParseAttributeState = {
    state: STATES.FIND_ATTRIBUTE_NAME,
    attributeName: "",
    attributeValue: true,
  };

  for (let i = 0; i < getCharacter.source.length + 4; i++) {
    if (parseAttributeState(parseState, getCharacter)) {
      break;
    }
  }

  return [parseState.attributeName, parseState.attributeValue];
}

function parseAttributeState(
  parseState: ParseAttributeState,
  getCharacter: CharacterGenerator,
) {
  return attributeStateParsers[parseState.state](parseState, getCharacter);
}

function findAttributeNameState(
  parseState: ParseAttributeState,
  getCharacter: CharacterGenerator,
) {
  findAttributeName(parseState, getCharacter);
  return false;
}

function parseAttributeValueState(
  parseState: ParseAttributeState,
  getCharacter: CharacterGenerator,
) {
  parseState.attributeValue = parseAttributeValue(getCharacter) || null;

  return true;
}

function findAttributeName(
  parseState: ParseAttributeState,
  getCharacter: CharacterGenerator,
) {
  const c = getCharacter.get();
  if (c && SPACE.has(c)) {
    getCharacter.next();
  } else {
    parseState.state = STATES.PARSE_ATTRIBUTE_NAME;
  }
}

function parseAttributeNameState(
  parseState: ParseAttributeState,
  getCharacter: CharacterGenerator,
) {
  parseState.attributeName = parseAttributeName(getCharacter);

  if (!parseState.attributeName) {
    return true;
  }

  parseState.state = STATES.FIND_EQUALS;

  return false;
}

function findEquals(
  parseState: ParseAttributeState,
  getCharacter: CharacterGenerator,
) {
  const c = getCharacter.get();

  if (c && SPACE.has(c)) {
    getCharacter.next();

    return false;
  }

  if (c === "=") {
    getCharacter.next();
    while (SPACE.has(getCharacter.get() ?? "")) getCharacter.next();
    parseState.state = STATES.PARSE_ATTRIBUTE_VALUE;

    return false;
  }

  return true;
}

function parseAttributeName(getCharacter: CharacterGenerator) {
  const start = getCharacter.getIndex();
  let c;
  while ((c = getCharacter.get()) !== null && !ATTRIBUTE_NAME_END_CHARACTERS.has(c)) {
    getCharacter.next();
  }
  return getCharacter.source.slice(start, getCharacter.getIndex());
}

function parseAttributeValue(getCharacter: CharacterGenerator) {
  const parseState: AttributeValueState = {
    singleQuotesFound: 0,
    doubleQuotesFound: 0,
    backtickQuotesFound: 0,
    attributeValue: "",
  };
  let c = getCharacter.next();

  while (c) {
    if (parseAttributeValueCharacter(parseState, c)) {
      return parseState.attributeValue;
    }

    c = getCharacter.next();
  }

  return parseState.attributeValue;
}

function parseAttributeValueCharacter(
  parseState: AttributeValueState,
  c: string,
) {
  if (c === '"') {
    return parseDoubleQuote(parseState);
  }

  if (isSingleQuoteDelimiter(parseState, c)) {
    return parseQuote(parseState, "singleQuotesFound");
  }

  if (isBacktickQuoteDelimiter(parseState, c)) {
    return parseQuote(parseState, "backtickQuotesFound");
  }

  parseState.attributeValue += c;

  return false;
}

function isSingleQuoteDelimiter(parseState: AttributeValueState, c: string) {
  return (
    c === "'" &&
    !parseState.doubleQuotesFound &&
    !parseState.backtickQuotesFound
  );
}

function isBacktickQuoteDelimiter(parseState: AttributeValueState, c: string) {
  return c === "`" && !parseState.doubleQuotesFound && !parseState.singleQuotesFound;
}

function parseQuote(
  parseState: AttributeValueState,
  quoteField: "singleQuotesFound" | "backtickQuotesFound",
) {
  parseState[quoteField]++;

  return parseState[quoteField] === 2;
}

function parseDoubleQuote(parseState: AttributeValueState) {
  // Escape "'s in single and backtick quote modes
  if (parseState.singleQuotesFound > 0 || parseState.backtickQuotesFound > 0) {
    parseState.attributeValue += `\"`;

    return false;
  }

  parseState.doubleQuotesFound++;

  return parseState.doubleQuotesFound === 2;
}

export { parseAttribute };
