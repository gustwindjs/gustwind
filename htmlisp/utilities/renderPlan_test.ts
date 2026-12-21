import assert from "node:assert/strict";
import test from "node:test";
import { astToHTMLSync, htmlispToHTML, htmlispToHTMLSync } from "../mod.ts";

test("static output is isolated by escape mode and component results stay dynamic", async () => {
  const htmlInput = '<div><span title="A&B">A&B</span><Label /></div>';
  for (const escapeByDefault of [true, false, true]) {
    let calls = 0;
    const options = {
      htmlInput, renderOptions: { escapeByDefault },
      components: { Label: () => `<b>${++calls}</b>` },
    };
    const s = escapeByDefault ? "A&amp;B" : "A&B";
    assert.equal(htmlispToHTMLSync(options), `<div><span title="${s}">${s}</span><b>1</b></div>`);
    assert.equal(await htmlispToHTML(options), `<div><span title="${s}">${s}</span><b>2</b></div>`);
  }
});

test("mutable public AST inputs bypass the private render cache", () => {
  const node = { type: "a", attributes: { href: "/" }, children: ["first"] };
  assert.equal(astToHTMLSync([node], htmlispToHTMLSync), '<a href="/">first</a>');
  node.attributes.href = "/new";
  node.children[0] = "second";
  assert.equal(astToHTMLSync([node], htmlispToHTMLSync), '<a href="/new">second</a>');
});

test("async bindings and siblings run concurrently and keep source order", async () => {
  const gate = Promise.withResolvers<string>();
  const output = htmlispToHTML({
    htmlInput: '<a &href="(slow)" title="label" &children="(fast)"></a><b &children="(end)" />',
    utilities: {
      slow: () => gate.promise,
      fast: async () => "first",
      end() { gate.resolve("/"); return "second"; },
    },
  });
  assert.equal(await output, '<a href="/" title="label">first</a><b>second</b>');
});

test("malformed bindings identify the attribute and source location", async () => {
  const options = { htmlInput: '<div>\n  <span\n    &children="bad value" />\n</div>' };
  const failure = /&children on <span> at line 3, column 5/;
  assert.throws(() => htmlispToHTMLSync(options), failure);
  await assert.rejects(htmlispToHTML(options), failure);
});

test("long text is not truncated at the former parser iteration limit", () => {
  const htmlInput = `<p>${"text".repeat(30000)}<b>end</b></p>`;
  assert.equal(htmlispToHTMLSync({ htmlInput }), htmlInput);
});
