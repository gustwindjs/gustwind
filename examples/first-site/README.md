# Build and preview your first site

Use Node.js 24.15+ on the 24.x line or Node.js 26 LTS, npm and Git.
The example imports Gustwind from npm. No repository build is required.

```bash
git clone --depth 1 --filter=blob:none --sparse https://github.com/gustwindjs/gustwind.git
cd gustwind
git sparse-checkout set examples/first-site
cd examples/first-site
npm install
npm run minimal
```

Open `build/index.html` and look for “Hello, Gustwind!”. `minimal.json`
maps `/` to `components/Page.html`. Edit the greeting and rebuild.

## Render Markdown

Run `npm run markdown`. Edit `article.md` and rerun the command. `routes.json`
binds `body` to the `article` operation in `sources.mjs`. It reads the file
through Gustwind so edits invalidate the page. The template uses `raw` for
the author's HTML. Marked does not sanitize HTML. Sanitize untrusted Markdown
output before passing it to this template.

## Preview and deploy

Replace `https://example.org` in `build.mjs` with your public site origin.
Then run:

```bash
npm run build
npm run preview
```

Open the printed URL, search for “article”, and check `/sitemap.xml` and
`/og.png`. Stop the server with Ctrl+C. `production.json` enables the search
UI. Edit `assets/site.css` to change the styling and `og.html` for the image.

For static hosting, use this example directory as the project root, run
`npm install` and `npm run build`, and publish `build/` at the domain root.
Keep the `pagefind/` and `assets/` directories. The `.gustwind/` cache can
be omitted from deployment. Check the same URLs on your host.
