import assert from "node:assert/strict";
import { htmlispToHTML, htmlispToHTMLSync } from "../htmlisp/mod.ts";

const card = '<article class="card"><a &href="url"><strong &children="title" /></a><p &children="description" /></article>';
const context = { url: "/post/", title: "A & B", description: "Example", items: Array.from({ length: 32 }, (_, i) => ({ name: `Item ${i}` })) };
const cases = [
  ["static", '<nav class="links"><a href="/">Home</a><span>Help</span></nav>', 5000],
  ["bindings", card, 3000],
  ["component", "<Card />", 2000],
  ["loop", '<ul &foreach="items as item"><li &children="item.name" /></ul>', 300],
  ["nested", `<ul &foreach="items as item"><li &children="(concat 'Label: ' (get props item.name) '!' (get props item.name))" /></ul>`, 300],
  ["escaping", '<p &children="description" />', 3000],
  ["unique", "<p>Unique</p>", 1500],
];

console.log(`Node ${process.version}; median µs/render, retained MiB after five batches`);
for (const [name, htmlInput, count] of cases) {
  const options = {
    htmlInput, components: { Card: card }, renderOptions: { escapeByDefault: true },
    context: name === "escaping" ? { description: `a<&"'>`.repeat(100) } : context,
  };
  const expected = htmlispToHTMLSync(options);
  assert.equal(await htmlispToHTML(options), expected);
  for (const sync of [true, false]) {
    let id = 0;
    async function batch(n) {
      let output;
      for (let i = 0; i < n; i++) {
        if (name === "unique") options.htmlInput = `<p>${sync}-${++id}</p>`;
        output = sync ? htmlispToHTMLSync(options) : await htmlispToHTML(options);
      }
      assert.equal(output, name === "unique" ? options.htmlInput : expected);
    }
    await batch(count);
    global.gc();
    const before = process.memoryUsage().heapUsed;
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      await batch(count);
      samples.push((performance.now() - start) * 1000 / count);
    }
    global.gc();
    const retained = (process.memoryUsage().heapUsed - before) / 2 ** 20;
    console.log(name, sync ? "sync" : "async", samples.sort((a, b) => a - b)[2].toFixed(2), retained.toFixed(2));
  }
}
