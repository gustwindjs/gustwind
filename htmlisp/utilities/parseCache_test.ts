import assert from "node:assert/strict";
import test from "node:test";
import { parseTag } from "../parsers/htmlisp/parseTag.ts";
import { cacheParser } from "./parseCache.ts";
import { htmlispToHTML, htmlispToHTMLSync } from "../mod.ts";

test("parser caches evict by recency and source length and bypass large inputs", () => {
  const parse = cacheParser((text) => ({ text }), 2, 32);
  const a = parse("a"), b = parse("b");
  assert.equal(parse("a"), a);
  parse("c");
  assert.notEqual(parse("b"), b);
  const bounded = cacheParser((text) => ({ text }), 10, 8);
  const first = bounded("aa");
  for (const key of ["bb", "cc", "dd", "ee"]) bounded(key);
  assert.notEqual(bounded("aa"), first);
  assert.notEqual(bounded("big"), bounded("big"));
});

test("a reused tree never stores evaluated bindings or loop state", async () => {
  const htmlInput = '<noop &type="tag" &foreach="items as row"><b &children="row" /></noop>';
  const ast = parseTag(htmlInput);
  assert.equal(parseTag(htmlInput), ast);
  const original = structuredClone(ast);
  await Promise.all(["div", "section", "main"].map(async (tag) => {
    const options = { htmlInput, context: { tag, items: [tag, "ok"] } };
    const expected = `<${tag}><b>${tag}</b><b>ok</b></${tag}>`;
    assert.equal(htmlispToHTMLSync(options), expected);
    assert.equal(await htmlispToHTML(options), expected);
  }));
  assert.deepEqual(ast, original);
});

test("shorthand stops at the first non-nullish scope, including falsy values", async () => {
  for (const value of [false, 0, ""]) {
    const options = {
      htmlInput: '<b &children="name"></b>',
      props: { name: value },
      context: { get name() { throw new Error("shadowed getter"); } },
    };
    const expected = value === 0 ? "<b>0</b>" : "<b></b>";
    assert.equal(htmlispToHTMLSync(options), expected);
    assert.equal(await htmlispToHTML(options), expected);
  }
});

test("escaping handles long strings, adjacent entities and overriding attributes", async () => {
  const prefix = "🌱".repeat(80);
  const options = {
    htmlInput: '<p &attrs="extra" &title="value" &children="value"></p>',
    context: { extra: { title: "hidden", checked: true, hidden: false }, value: prefix + `&<>"'&` },
    renderOptions: { escapeByDefault: true },
  };
  const text = prefix + "&amp;&lt;&gt;&quot;&#39;&amp;";
  const expected = `<p checked title="${text}">${text}</p>`;
  assert.equal(htmlispToHTMLSync(options), expected);
  assert.equal(await htmlispToHTML(options), expected);
});
