import assert from "node:assert/strict";
import test from "node:test";
import { htmlispToHTML, htmlispToHTMLSync } from "../mod.ts";

test("sync rendering rejects nested async utilities before passing a promise to the caller", async () => {
  const input = {
    htmlInput: '<p &children="(outer (inner))"></p>',
    utilities: {
      inner: async () => "ready",
      outer(value: string) {
        assert.equal(value, "ready");
        return value;
      },
    },
  };
  assert.throws(() => htmlispToHTMLSync(input), /Utility "inner".*Promise/);
  assert.equal(await htmlispToHTML(input), "<p>ready</p>");
});

test("utility failures retain the original error in both renderers", async () => {
  const failure = new Error("failed lookup");
  const input = {
    htmlInput: '<p &children="(lookup)"></p>',
    utilities: { lookup() { throw failure; } },
  };
  assert.throws(() => htmlispToHTMLSync(input), (error) => error === failure);
  await assert.rejects(htmlispToHTML(input), (error) => error === failure);
  const rejected = { ...input, utilities: { lookup: async () => { throw failure; } } };
  assert.throws(() => htmlispToHTMLSync(rejected), /Utility "lookup".*Promise/);
  await assert.rejects(htmlispToHTML(rejected), (error) => error === failure);
});
