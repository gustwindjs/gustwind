import assert from "node:assert/strict";
import { compile, htmlispToHTML, htmlispToHTMLSync, raw, isRawHtml } from "htmlisp";

assert.throws(() => import.meta.resolve("gustwind"), /Cannot find package/);
const escaped = !process.argv[2].startsWith("0.");
const htmlInput = '<ul &foreach="items as item"><Entry &title="item.title" /></ul>';
const template = compile(htmlInput);
const options = {
  components: { Entry: '<li &title="title" &children="title" />' },
  context: { items: Array.from({ length: 128 }, (_, i) => ({ title: `A&B ${i}` })) },
};
const expected = "<ul>" + options.context.items.map(({ title }) => {
  const text = escaped ? title.replace("&", "&amp;") : title;
  return `<li title="${text}">${text}</li>`;
}).join("") + "</ul>";
assert.equal(template.renderSync(options), expected);
assert.equal(await template.render(options), expected);
assert.equal(htmlispToHTMLSync({ ...options, htmlInput }), expected);
assert.equal(await htmlispToHTML({ ...options, htmlInput }), expected);
assert.equal(compile("<p>&copy;</p>").renderSync({
  renderOptions: { escapeByDefault: true, decodeTemplateEntities: true },
}), "<p>©</p>");
const trusted = raw("<i>demo</i>");
assert.equal(isRawHtml(trusted), true);
if (escaped) assert.equal(isRawHtml(structuredClone(trusted)), false);
assert.throws(() => compile("<div>\n</p>"), /line 2, column 1/);
console.log(`Verified standalone htmlisp@${process.argv[2]} before installing Gustwind.`);
