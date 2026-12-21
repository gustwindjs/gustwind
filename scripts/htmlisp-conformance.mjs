import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as standalone from "htmlisp";
import * as bundled from "gustwind/htmlisp";

const guide = await readFile("node_modules/htmlisp/README.md", "utf8");
const block = /<!-- htmlisp-examples -->\s*```json\s*([\s\S]*?)```/.exec(guide);
assert.ok(block, "Missing executable examples in the installed HTMLisp guide");
const examples = JSON.parse(block[1]);
assert.ok(examples.length > 0);

const [gustwindVersion, htmlispVersion] = process.argv.slice(2);
for (const [api, version] of [[standalone, htmlispVersion], [bundled, gustwindVersion]]) {
  const { htmlispToHTML: render, htmlispToHTMLSync: sync } = api;
  const escaped = !version.startsWith("0.");
  const message = '<i>"A&B"</i>';
  const safe = "&lt;i&gt;&quot;A&amp;B&quot;&lt;/i&gt;";
  const htmlInput = '<p &title="message" &children="message"></p>';
  const compiled = api.compile(htmlInput);
  assert.equal(compiled.renderSync({ context: { message } }),
    `<p title="${escaped ? safe : message}">${escaped ? safe : message}</p>`);
  assert.equal(await compiled.render({ context: { message: "next" } }), '<p title="next">next</p>');
  assert.equal(await api.compile('<p>A&amp;B</p>').render({
    renderOptions: { escapeByDefault: true, decodeTemplateEntities: true },
  }), "<p>A&amp;B</p>");
  for (const renderer of [render, sync]) {
    const literal = `<script>const f = () => "a" && "b";</script><style>a > b { content: "&"; }</style>`;
    assert.equal(await renderer({ htmlInput: literal, renderOptions: { escapeByDefault: true } }), literal);
    assert.equal(await renderer({ htmlInput: '<script &children="message"></script>',
      context: { message }, renderOptions: { escapeByDefault: true } }), `<script>${safe}</script>`);
    for (const escapeByDefault of [undefined, true, false]) {
      const text = (escapeByDefault ?? escaped) ? safe : message;
      assert.equal(await renderer({ htmlInput, context: { message }, renderOptions: { escapeByDefault } }),
        `<p title="${text}">${text}</p>`);
    }
    for (const other of [standalone, bundled]) {
      assert.equal(await renderer({ htmlInput: '<p &children="message"></p>',
        context: { message: other.raw(message) } }), `<p>${message}</p>`);
    }
  }
  if (escaped) assert.equal(api.isRawHtml(JSON.parse(JSON.stringify(api.raw(message)))), false);
  for (const { input, output } of examples) {
    assert.equal(sync(structuredClone(input)), output, input.htmlInput);
    assert.equal(await render(structuredClone(input)), output, input.htmlInput);
  }
  const call = {
    htmlInput: '<p &children="(join (get props name) (get context name))"></p>',
    props: { name: "A" }, context: { name: "B" },
    utilities: { join: (a, b) => `${a}:${b}` },
  };
  assert.equal(sync(call), "<p>A:B</p>");
  assert.equal(await render(call), "<p>A:B</p>");
  const error = new Error("utility failed");
  const broken = { ...call, utilities: { join() { throw error; } } };
  assert.throws(() => sync(broken), (caught) => caught === error);
  await assert.rejects(render(broken), (caught) => caught === error);

  const slow = { ...call, utilities: { join: async (a, b) => `${a}:${b}` } };
  assert.equal(await render(slow), "<p>A:B</p>");
  assert.throws(() => sync(slow), /Utility "join".*Promise/);
  const component = { htmlInput: "<Note />", components: { Note: async () => "<b>ok</b>" } };
  assert.equal(await render(component), "<b>ok</b>");
  assert.throws(() => sync(component), /Component "Note".*Promise/);
  const slot = { htmlInput: "<Card><slot>text</slot></Card>", components: { Card: "<p></p>" } };
  assert.throws(() => sync(slot), /missing a name/);
  await assert.rejects(render(slot), /missing a name/);
}
console.log(`HTMLisp: ${examples.length} guide examples plus utility, component and error checks passed in both packages.`);
