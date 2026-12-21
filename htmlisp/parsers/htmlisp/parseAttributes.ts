import { parseAttribute } from "./parseAttribute.ts";
import type { CharacterGenerator } from "../types.ts";
import type { Attributes } from "../../../types.ts";

function parseAttributes(getCharacter: CharacterGenerator) {
  const attributes: Attributes = {};

  while (true) {
    const start = getCharacter.getIndex();
    const [k, v] = parseAttribute(getCharacter);

    if (k) {
      if (getCharacter.getIndex() <= start) throw new SyntaxError("Attribute parser stalled");
      attributes[k] = v;
    } else {
      break;
    }

    if (getCharacter.get() === null) {
      break;
    }
  }

  return attributes;
}

export { parseAttributes };
