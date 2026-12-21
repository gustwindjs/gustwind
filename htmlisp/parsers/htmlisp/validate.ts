// Compilation requires complete templates. Keep recovery in the ordinary
// parser independent so an earlier permissive cache hit cannot skip checks.
export function validateMarkup(source: string) {
  const stack: { name: string; start: number }[] = [];
  function fail(message: string, index: number): never {
    const lines = source.slice(0, index).split("\n");
    throw new SyntaxError(`${message} at line ${lines.length}, column ${lines.at(-1)!.length + 1}`);
  }
  const token = /[^\s"'`=<>/?]+/y;
  const space = /[ \t\r\n\f]+/y;
  let i = 0;
  function skipSpace() {
    space.lastIndex = i;
    if (space.test(source)) i = space.lastIndex;
  }
  function name() {
    token.lastIndex = i;
    const match = token.exec(source) ?? fail("Expected name", i);
    i = token.lastIndex;
    return match[0];
  }
  while ((i = source.indexOf("<", i)) >= 0) {
    const start = i++;
    if (source.startsWith("!--", i)) {
      const end = source.indexOf("-->", i + 3);
      if (end < 0) fail("Unclosed comment", start);
      i = end + 3;
      continue;
    }
    if (source[i] === "/") {
      i++;
      const closing = name();
      const open = stack.pop();
      if (!open || open.name !== closing) {
        fail(`Unexpected </${closing}>${open ? `; expected </${open.name}>` : ""}`, start);
      }
      skipSpace();
      if (source[i++] !== ">") fail("Invalid closing tag", start);
      continue;
    }
    const instruction = source[i] === "?";
    if (instruction) i++;
    const tag = name();
    const seen = new Set<string>();
    while (true) {
      const before = i;
      skipSpace();
      if (i >= source.length) fail(`Unclosed <${tag}>`, start);
      if (source[i] === ">" || source[i] === "/" || source[i] === "?") break;
      if (i === before) fail("Expected space before attribute", i);
      const pos = i;
      const key = name();
      if (seen.has(key)) fail(`Duplicate attribute ${key}`, pos);
      seen.add(key);
      const end = i;
      skipSpace();
      if (source[i] !== "=") {
        if (key.startsWith("&")) fail(`Missing binding for ${key}`, pos);
        i = end;
        continue;
      }
      i++;
      skipSpace();
      const quote = source[i++];
      if (!['"', "'", "`"].includes(quote)) fail(`Expected quoted ${key}`, pos);
      const close = source.indexOf(quote, i);
      if (close < 0) fail(`Unclosed attribute ${key}`, pos);
      if (key.startsWith("&") && !source.slice(i, close).trim()) fail(`Empty binding for ${key}`, pos);
      i = close + 1;
    }
    const single = source[i] === (instruction ? "?" : "/");
    if (single) i++;
    if (source[i++] !== ">" || (instruction && !single)) fail(`Invalid <${tag}>`, start);
    if (single || tag.startsWith("!")) continue;
    stack.push({ name: tag, start });
    if (stack.length > 128) fail("HTMLisp element nesting exceeds 128", start);
    if (tag === "script" || tag === "style") {
      i = source.indexOf(`</${tag}>`, i);
      if (i < 0) fail(`Unclosed <${tag}>`, start);
    }
  }
  const open = stack.at(-1);
  if (open) fail(`Unclosed <${open.name}>`, open.start);
}
