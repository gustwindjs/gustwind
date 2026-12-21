# HTMLisp

HTMLisp is a light extension of HTML meant for templating. In other words, HTMLisp accepts a context, allows binding it, and supports basic features, such as iteration. All the features have been implemented using as HTML attribute extensions meaning HTML-oriented tooling works well with HTMLisp out of the box. HTMLisp is the default option for templating in Gustwind although technically you could bring your own solution.

I've listed the main features below:

* Support for data binding from global context or props
* Scoped shorthand lookup inside expression bindings
* Named components - these allow reuse of markup and building your own abstractions that compile to HTML
* Function components in addition to string components
* Iteration - to allow expanding arrays into more complex markup, such as a list, iteration is supported
* Visibility control - hiding entire portions of markup is possible
* `fragment` and `noop` helpers - for cases where you want logic or composition without emitting a parent element
* Structured attributes through `&attrs`
* Escaped output with explicit trusted HTML
* `eval` free - to support execution in environments without support for JavaScript `eval` the solution does not rely on `eval`

## Compatibility

The standalone `htmlisp` package and `gustwind/htmlisp` ship independently.
Gustwind bundles its own copy. Installing another `htmlisp` version does not
replace it. The two entry points built from the same revision must produce
the same markup and errors for the examples below. For a site that uses both,
check the exact versions in its lockfile when upgrading. The compatibility
contract covers rendering and the raw HTML helpers. AST and LaTeX APIs remain
experimental.

`htmlispToHTML` returns a promise; `htmlispToHTMLSync` returns a string.
With synchronous components and utilities, expect identical output. Use the
async entry point if either can return a promise. Sync rendering throws when
a utility or component returns a promise, including inside nested calls.
Errors thrown by utilities propagate to the caller in both modes.

## Standalone 1.0 reference

Use Node.js 24 or newer with ES modules. To test the candidate after it is
published, install `htmlisp@1.0.0-rc.1`. Save this as `example.mjs` and run
`node example.mjs`:

```js
import { compile } from "htmlisp";

const list = compile('<ul &foreach="items as item"><li &children="item.name" /></ul>');
console.log(list.renderSync({ context: { items: [{ name: "A & B" }] } }));
// <ul><li>A &amp; B</li></ul>
```

The standalone 1.x contract covers `compile`, `render` and `renderSync` on
its result, `htmlispToHTML`, `htmlispToHTMLSync`, `raw`, `isRawHtml` and
`unwrapRawHtml`. Stable types are `HtmlispToHTMLParameters`, `HtmlispRenderOptions`,
`Attributes`, `Components`, `HTMLispComponent`, `Context`, `RawHtml` and
`Utilities`. Timing hooks, entity decoding, AST interfaces, LaTeX and BibTeX
helpers are experimental. Treat raw wrappers as opaque.

| Syntax | Meaning |
| --- | --- |
| `title="hello"` / `disabled` | Quoted literal / boolean attribute |
| `&title="post.title"` | Scoped data lookup |
| `&children="(get props title)"` | Explicit lookup; prepend to literal children |
| `&attrs="attributes"` | Attribute map; explicit attributes win |
| `&foreach="posts as post"` | Repeat children with an item alias |
| `&visibleIf="enabled"` | Conditionally render the element |
| `<Card />` / `<slot name="body">…</slot>` | Component / named content |
| `<fragment>` / `<noop>` | Wrapper-free output / local scope and optional dynamic `type` |

Use matching case-sensitive closing tags or `/>` even for HTML void
elements. HTMLisp normally expands `<br />` to `<br></br>`. Quote values
with single quotes, double quotes or backticks. Use single quotes inside
calls for literal arguments containing spaces. HTML comments and `__`
attributes are omitted. Indentation-only text between tags can be dropped;
put significant spaces in a text binding. Literal lowercase `script` and
`style` bodies end at their exact closing tag.

`compile` checks the supplied source for incomplete or mismatched tags,
duplicate attributes, missing quotes and unbalanced calls. The regular
renderers retain recovery for partial input (for example `</wrong>` can
close the current element). Compile each separately supplied component
source to check it before rendering. HTMLisp allows 128 nested elements,
128 nested calls and 64 nested template invocations. These are separate
limits; arbitrary user JavaScript and data sizes remain the caller's responsibility.

## Repeated rendering

The regular renderers cache parsed templates by source text. For a fixed
template, `compile` also prepares bindings up front and keeps the tree for
as long as you keep the returned object, even after cache eviction:

```ts
import { compile } from "htmlisp"; // or "gustwind/htmlisp"

const link = compile('<a &href="url" &children="label"></a>');
const options = {
  context: { url: "/guide/", label: "A & B" },
  renderOptions: { escapeByDefault: true },
};
link.renderSync(options); // <a href="/guide/">A &amp; B</a>
await link.render(options); // same output, supports async utilities
```

Both methods take the usual options except `htmlInput`. Only the template
is shared. Each invocation supplies its own context, components and hooks.
Compilation checks bindings even inside hidden branches. Invalid binding
syntax reports the attribute, tag, line and column. No code is generated.

To use HTML character references in template text or literal attributes, set
`renderOptions: { escapeByDefault: true, decodeTemplateEntities: true }`.
For example `&nbsp;` becomes a nonbreaking space and `A&amp;B` renders as
`A&amp;B`. Only semicolon-terminated references are decoded, once, after
parsing. Bindings, context data and literal script/style text are unchanged.
The option is off by default and has no effect when escaping is disabled.

Run `npm run benchmark:htmlisp` in the repository to measure both paths.
It reports median microseconds per render and heap change after forced
garbage collection. Small negative heap changes can occur. Use the same
Node version and machine when comparing revisions. See the [benchmark
results and guidance](https://github.com/gustwindjs/gustwind/blob/main/htmlisp/performance.md).

## Expressions

If you understand how Lisp evaluation works, then you understand how Gustwind templating works. To give a concrete example, consider the component example below:

```html
<div>
  <SiteLink
    &children="title"
    &href="(urlJoin blog slug)"
  />
</div>
```

Note the `&` before the attribute name as that signifies an expression binding.

HTMLisp supports two styles inside those bindings:

**Lisp-style utility calls**

```html
<a &href="(urlJoin blog (get props slug))"></a>
```

**Scoped shorthand lookup**

```html
<a &href="post.slug" &children="message"></a>
```

Shorthand lookup resolves in this order:

1. `local`
2. `props`
3. `context`

For each dotted path, lookup skips `null` and `undefined` and keeps `false`,
zero and empty strings. `noop` can introduce a local binding. Loop items
extend props. Use `(get props name)` or `(get context name)` to select a
specific scope even when a local value shadows it.

Nested utility calls are evaluated before the outer call, with arguments
passed in written order. Use explicit lookups for data arguments, for example
`(join (get props name) (get context name))`. A regular utility function can
read `this.context`, `this.props` and `this.local`. Rendered children passed
to a custom utility arrive as strings.

The Lisp-style form remains fully supported and is still useful when you want utility calls or explicit lookups.

## Escaping And Raw HTML

### Migrating to 1.0

When upgrading from `0.100.0`, first run your templates with escaping
enabled and check generated HTML. Prefer `items as item` and `item.title`
over implicit item fields, which can shadow outer props. Existing item
fields remain available. Prefer passing `raw(trustedHtml)` from JavaScript:
the template utility `(raw name)` looks up the string first and falls back
to the literal if missing. Use `fragment` for grouping and `noop` for local
bindings. Both remain supported.

Keep data in bindings. Function component results and strings passed to
`render` are trusted template source. Never concatenate untrusted input into
them. Select dynamic tag names, `&attrs` keys, URL schemes, scripts and
styles from application-controlled allowlists. Invalid dynamic tag names
and attribute separators now throw. Syntactically valid names such as
`onclick` still require an application policy. Raw values bypass escaping
even in attributes; never put trusted HTML fragments in attribute values.

Starting with 1.0 candidates, both renderers escape text and attribute
values by default. Each package switches at its own 1.0 release. To preview
the change in 0.x, enable `escapeByDefault`:

```ts
import { htmlispToHTML, raw } from "htmlisp";

await htmlispToHTML({
  htmlInput: `<div &children="message"></div>`,
  props: { message: "<em>unsafe</em>" },
  renderOptions: { escapeByDefault: true },
});
```

That renders:

```html
<div>&lt;em&gt;unsafe&lt;/em&gt;</div>
```

When you want to inject trusted HTML explicitly, use `raw(...)`:

```html
<div &children="(raw summaryHtml)"></div>
```

or pass a raw value from TypeScript:

```ts
raw("<strong>trusted</strong>");
```

`raw` marks a trusted string for direct output. It does not sanitize HTML.
Review Markdown output, generated HTML and already encoded entities before
upgrading. Pass ordinary text unescaped so it is encoded exactly once. Wrap
only trusted markup with `raw` after sanitizing any untrusted content. In 1.0
JSON data cannot stand in for a trusted wrapper: recheck the string and call
`raw` after deserialization. For a temporary compatibility override, pass
`renderOptions: { escapeByDefault: false }` to either rendering function.
Literal `script` and `style` source is preserved. Bound values still follow
the escaping option. Escaping does not validate URL schemes or make arbitrary templates, script
contents or function component code safe. Only use trusted templates.

## Iteration

To allow iteration over data, there is a specific `&foreach` syntax as shown below:

```html
<ul &foreach="blogPosts">
  <li class="inline">
    <SiteLink
      &children="title"
      &href="(urlJoin blog slug)"
    />
  </li>
</ul>
```

The expression given to `&foreach` should produce an array. For each item, object fields are merged into the current `props` scope. In case the array contains pure values such as strings or numbers, those are exposed through `value`.

```html
<ul &foreach="blogPosts">
  <li &children="value"></li>
</ul>
```

If you want an explicit alias for the current loop item, use `as`:

```html
<dl>
  <noop &foreach="readonlyFields as field">
    <dd &children="field.text"></dd>
  </noop>
</dl>
```

Alias behavior is additive:

* object fields are still exposed directly for compatibility
* `value` starts as the current item; an object field named `value` can override it
* the alias points to the full current item

That means both of the following remain valid:

```html
<ul &foreach="blogPosts as post">
  <li &title="value" &children="post"></li>
</ul>
```

## Visibility

Given there are times when you might want to remove a part of the DOM structure based on an expression, there is `&visibleIf` helper that works as below:

```html
<body>
  <MainNavigation />
  <aside
    &visibleIf="showToc"
    class="fixed top-16 pl-4 hidden lg:inline"
  >
    <TableOfContents />
  </aside>
  <main &children="content"></main>
  <MainFooter />
  <Scripts />
</body>
```

`&visibleIf` removes the entire element for `false`, `undefined` or a value
with length zero (including `""` and `[]`). The number `0` stays visible.

## Fragment And Noop

Use `fragment` when you want composition without wrapper markup:

```html
<fragment>
  <Button />
  <Button />
</fragment>
```

or:

```html
<fragment &children="submitButton"></fragment>
```

Given there are also cases where you want to perform an operation but not generate markup directly, `noop` still exists. It remains useful for advanced cases such as local bindings and dynamic tag replacement.

**Do nothing**

```html
<noop />
```

**Iterate without generating a parent element**

```html
<noop &foreach="scripts">
  <script &type="type" &src="src"></script>
</noop>
```

**Replace type based on a given prop**

```html
<noop
  &type="type"
  &class="class"
  &children="(processMarkdown children)"
></noop>
```

As a rule of thumb:

* use `fragment` for plain composition
* use `noop` when you need its local-binding or dynamic-type behavior

## Comments

There is a commenting syntax that allows documenting and gets removed through processing:

```html
<div __reference="https://gustwind.js.org/">Site creator</div>
```

## Components

With a component map, capitalized names such as `SiteLink` resolve by exact
key. All-uppercase tags are excluded. A missing component raises an error.
Literal attributes become props, evaluated bindings override literals, and
named slots override props of the same name. Nested markup becomes `children`.
String templates receive already rendered children as trusted markup to avoid
double escaping; function components receive the rendered string.

HTMLisp supports both string components and function components.

**String components**

```ts
const components = {
  Button: `<button &children="children"></button>`,
};
```

**Function components**

```ts
const components = {
  Button: (props) => `<button>${props.children}</button>`,
};
```

Function components are useful when you want TypeScript-level authoring and typing instead of large inline template strings.

The async renderer accepts async component functions. The sync renderer accepts sync component functions only.

## Structured Attributes

For helper components that need to pass through normal HTML attributes, use `&attrs`:

```html
<button
  &type="type"
  &class="className"
  &attrs="extraAttributes"
  &children="label"
></button>
```

Attribute map behavior is:

* string values are escaped when `escapeByDefault` is enabled
* `true` becomes a boolean attribute
* `false`, `null`, and `undefined` are omitted
* explicit attributes win over values coming from `&attrs`

## Slots

To make it convenient to construct complex components that accept structures from the consumer, there is support for slots as below:

```html
<BaseLayout>
  <slot name="content">Main content goes here</slot>
  <slot name="aside"><TableOfContents /></slot>
</BaseLayout>
```

Read a slot with `&children="(get props content)"` or the equivalent
shorthand. A slot without a name raises an error. Iterating over a non-array
or calling an unknown utility also raises an error. Sync calls throw; async
calls reject. Error wording may change.

## Executable examples

Each `input` is the argument to either renderer. The package checks run these
examples against both installed entry points and compare the exact output.

<!-- htmlisp-examples -->
```json
[
  {
    "input": {
      "htmlInput": "<noop name=\"local\"><p &children=\"name\"></p><p &children=\"(get props name)\"></p></noop>",
      "props": { "name": "parent" },
      "context": { "name": "site" }
    },
    "output": "<p>local</p><p>parent</p>"
  },
  {
    "input": {
      "htmlInput": "<ul &foreach=\"items as row\"><li &visibleIf=\"row.show\" &children=\"row.name\"></li></ul>",
      "context": { "items": [{ "name": "A", "show": true }, { "name": "B", "show": false }] }
    },
    "output": "<ul><li>A</li></ul>"
  },
  {
    "input": {
      "htmlInput": "<Card title=\"News\"><slot name=\"body\"><b>Today</b></slot></Card>",
      "components": { "Card": "<h2 &children=\"title\"></h2><main &children=\"body\"></main>" }
    },
    "output": "<h2>News</h2><main><b>Today</b></main>"
  },
  {
    "input": {
      "htmlInput": "<Button><span>A & B</span></Button>",
      "components": { "Button": "<button &children=\"children\"></button>" },
      "renderOptions": { "escapeByDefault": true }
    },
    "output": "<button><span>A &amp; B</span></button>"
  },
  {
    "input": {
      "htmlInput": "<p &children=\"html\"></p><p &children=\"(raw (get context html))\"></p>",
      "context": { "html": "<i>Trusted</i>" },
      "renderOptions": { "escapeByDefault": true }
    },
    "output": "<p>&lt;i&gt;Trusted&lt;/i&gt;</p><p><i>Trusted</i></p>"
  }
]
```

## Playground

Use the playground below to experiment with the syntax and see how it converts to HTML:

:TemplatingPlayground:

> Note that this playground works only on [Gustwind website](https://gustwind.js.org/templating/).

## License

MIT.
