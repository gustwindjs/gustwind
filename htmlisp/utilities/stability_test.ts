import test from "node:test";
import assert from "node:assert/strict";
import { compile, htmlispToHTML, htmlispToHTMLSync } from "../mod.ts";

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
