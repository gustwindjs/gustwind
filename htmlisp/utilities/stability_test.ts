import test from "node:test";
import assert from "node:assert/strict";
import { compile, htmlispToHTML, htmlispToHTMLSync } from "../mod.ts";

test("dynamic names reject separators while data and slot text escape once", async () => {
  for (const [htmlInput, value] of [
    ['<noop &type="value" />', 'a title="extra"'],
    ['<p &attrs="value" />', { "two names": true }],
    ['<p &attrs="value" />', { 'a"': "x" }],
  ] as const) {
    const template = compile(htmlInput);
    const options = { context: { value } };
    assert.throws(() => template.renderSync(options), /Invalid dynamic/);
    await assert.rejects(template.render(options), /Invalid dynamic/);
  }
  const template = compile('<Card><slot name="body"><noop &type="tag" &attrs="attrs" &children="text" /></slot></Card>');
  const options = {
    context: { tag: "x-label", attrs: { "aria-label": '"<&' }, text: "<&" },
    components: { Card: '<div &children="body" />' },
  };
  const expected = '<div><x-label aria-label="&quot;&lt;&amp;">&lt;&amp;</x-label></div>';
  assert.equal(template.renderSync(options), expected);
  assert.equal(await template.render(options), expected);
});

test("renderer errors trace component calls without changing utility exceptions", async () => {
  const template = compile("<Outer />");
  const components = { Outer: "\n<Inner />", Inner: '<p &children="(missing)" />' };
  const trace = /"missing".*?\n  in <p> at line 1, column 1\n  in <Inner> at line 2, column 1\n  in <Outer>/;
  assert.throws(() => template.renderSync({ components }), trace);
  await assert.rejects(template.render({ components }), trace);
  const failure = Object.freeze(new Error("user failure"));
  const utilities = { missing() { throw failure; } };
  assert.throws(() => template.renderSync({ components, utilities }), (e) => e === failure);
  await assert.rejects(template.render({ components, utilities }), (e) => e === failure);
});

test("recursive components and render expressions stop at the invocation limit", async () => {
  const source = '<fragment &children="(render (get context source))" />';
  for (const options of [
    { htmlInput: "<Loop />", components: { Loop: "<Loop />" } },
    { htmlInput: source, context: { source } },
  ]) {
    assert.throws(() => htmlispToHTMLSync(options), /template nesting exceeds/);
    await assert.rejects(htmlispToHTML(options), /template nesting exceeds/);
  }
});

test("strict compilation detects incomplete source even after permissive parsing", () => {
  const htmlInput = "<p>text</wrong>";
  assert.equal(htmlispToHTMLSync({ htmlInput }), "<p>text</p>");
  for (const input of [htmlInput, "<a", "<div>", "</p>", '<p title="x>',
    "<p a=1 />", "<p a a />", "<!--", '<p &id="" />', '<p &id="(id a) b"/>']) {
    assert.throws(() => compile("\n " + input), /line 2, column \d+/);
  }
});

test("comments are inert and literal raw text can include markup", async () => {
  const raw = `<script>if (x < 2) show("<Thing />")</script><style>a {content:"<"}</style>`;
  const htmlInput = `<p\tid = "A">a<!-- <Missing /> -->b</p>` + raw;
  const expected = `<p id="A">ab</p>` + raw;
  assert.equal(compile(htmlInput).renderSync(), expected);
  assert.equal(await htmlispToHTML({ htmlInput }), expected);
});

test("nesting limits fail before exhausting the JavaScript stack", () => {
  for (const htmlInput of ["<p>".repeat(150) + "</p>".repeat(150),
    `<p &children="${"(id ".repeat(150)}x${")".repeat(150)}" />`]) {
    assert.throws(() => compile(htmlInput), /nesting exceeds/);
    assert.throws(() => htmlispToHTMLSync({ htmlInput }), /nesting exceeds/);
  }
});

test("seeded generated inputs terminate and agree across rendering modes", async () => {
  let seed = 41;
  const pick = (n: number) => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n;
  const tokens = ["<", ">", "/", "=", "a", " ", "\n", '"', "'", "`", "&", "(", ")", "!", "😀"];
  for (let i = 0; i < 1000; i++) {
    const text = Array.from({ length: 1 + pick(70) }, () => tokens[pick(tokens.length)]).join("");
    const options = { context: { text }, renderOptions: { escapeByDefault: true } };
    const valid = `<p &children="text" />`.repeat(1 + pick(5));
    const expected = htmlispToHTMLSync({ htmlInput: valid, ...options });
    assert.equal(await compile(valid).render(options), expected);
    let result;
    try {
      result = htmlispToHTMLSync({ htmlInput: text });
    } catch (error) {
      assert.ok(error instanceof Error && !(error instanceof RangeError));
      await assert.rejects(htmlispToHTML({ htmlInput: text }), { message: error.message });
      continue;
    }
    assert.equal(await htmlispToHTML({ htmlInput: text }), result);
  }
});
