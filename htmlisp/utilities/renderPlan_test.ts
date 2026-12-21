import assert from "node:assert/strict";
import test from "node:test";
import { astToHTMLSync, compile, htmlispToHTML, htmlispToHTMLSync } from "../mod.ts";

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

test("nested calls do not replay work when only one argument is asynchronous", async () => {
  const template = compile(`<p &children="(concat (first) (later) (last))" />`);
  const calls: string[] = [];
  const gate = Promise.withResolvers<string>();
  const result = await template.render({ utilities: {
    first() { calls.push("first"); return "a"; },
    later() { calls.push("later"); return gate.promise; },
    last() { calls.push("last"); gate.resolve("b"); return "c"; },
  } });
  assert.equal(result, "<p>abc</p>");
  assert.deepEqual(calls, ["first", "later", "last"]);
});

test("malformed bindings identify the attribute and source location", async () => {
  const options = { htmlInput: '<div>\n  <span\n    &children="bad value" />\n</div>' };
  const failure = /&children on <span> at line 3, column 5/;
  assert.throws(() => compile(options.htmlInput), failure);
  assert.throws(() => compile('<p\n &children="(get context a" />'), /Unclosed call.*line 2, column 2/);
  assert.throws(() => compile('<p &children="(get props a))" />'), /Unexpected \)/);
  assert.throws(() => compile(`<p &children="(concat 'abc)" />`), /Unclosed quote/);
  assert.equal(compile(`<p &children="(concat '(')" />`).renderSync(), "<p>(</p>");
  assert.throws(() => htmlispToHTMLSync(options), failure);
  await assert.rejects(htmlispToHTML(options), failure);
});

test("compiled trees retain no invocation state across eviction or async calls", async () => {
  const template = compile('<Note &label="(lookup)" />');
  for (let i = 0; i < 600; i++) htmlispToHTMLSync({ htmlInput: `<p>${i}</p>` });
  const components = { Note: '<em &children="label"></em>' };
  const hooks: string[] = [];
  assert.equal(template.renderSync({
    components, utilities: {
      lookup: () => "sync",
      _onRenderStart: () => hooks.push("start"),
      _onRenderEnd: () => hooks.push("end"),
    },
  }), "<em>sync</em>");
  assert.deepEqual(hooks, ["start", "start", "end", "end"]);
  const asyncOptions = (label: string) => ({ components, utilities: { lookup: async () => label } });
  assert.throws(() => template.renderSync(asyncOptions("async")), /Promise/);
  assert.deepEqual(await Promise.all(["a", "b"].map((s) => template.render(asyncOptions(s)))),
    ["<em>a</em>", "<em>b</em>"]);
});

test("prepared paths respect utility overrides, shadowing and missing values", async () => {
  const template = compile('<a &href="item.url" &children="(get props item.name fallback)" />');
  const options = { context: { item: { url: "/" } }, props: { item: { url: null } } };
  assert.equal(template.renderSync(options), '<a href="/">fallback</a>');
  assert.equal(await template.render({
    ...options,
    utilities: { resolve: async () => "/override", get: () => "custom" },
  }), '<a href="/override">custom</a>');
  assert.equal(template.renderSync({ props: { item: { name: 0, url: "/item" } } }),
    '<a href="/item">0</a>');
});

test("component utilities are inherited without leaking sibling overrides", async () => {
  const template = compile("<Left /><Right />");
  const options = {
    components: { Left: "<Label />", Right: "<Label />", Label: '<b &children="(message)" />' },
    utilities: { message: () => "default" },
    componentUtilities: { Left: { message: () => "left" } },
  };
  assert.equal(template.renderSync(options), "<b>left</b><b>default</b>");
  assert.equal(await template.render(options), "<b>left</b><b>default</b>");
});

test("only template literals opt into entity decoding, before escaping", async () => {
  const htmlInput = '<p title="A&amp;B">&nbsp;&#65;&lt;x&gt;<b &children="text" /></p><script>"&amp;"</script>';
  const template = compile(htmlInput);
  const context = { text: "&lt;user&gt;" };
  const renderOptions = { escapeByDefault: true, decodeTemplateEntities: true };
  const expected = '<p title="A&amp;B">\u00a0A&lt;x&gt;<b>&amp;lt;user&amp;gt;</b></p><script>"&amp;"</script>';
  assert.equal(template.renderSync({ context, renderOptions }), expected);
  assert.equal(await htmlispToHTML({ htmlInput, context, renderOptions }), expected);
  assert.match(template.renderSync({ context, renderOptions: { escapeByDefault: true } }), /A&amp;amp;B/);
  assert.match(await template.render({ context, renderOptions: { ...renderOptions, escapeByDefault: false } }), /&nbsp;&#65;/);
});

test("long text is not truncated at the former parser iteration limit", () => {
  const htmlInput = `<p>${"text".repeat(30000)}<b>end</b></p>`;
  assert.equal(htmlispToHTMLSync({ htmlInput }), htmlInput);
});
