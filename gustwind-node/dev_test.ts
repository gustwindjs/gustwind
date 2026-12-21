import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDevServer } from "./dev.ts";

test(
  "gustwind-node serves routes and generated assets through the Vite dev server",
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-dev-"));

    try {
      await mkdir(path.join(cwd, "public"), { recursive: true });
      await writeFile(path.join(cwd, "public", "copied.txt"), "copied\n");
      await writeFile(
        path.join(cwd, "routes.json"),
        JSON.stringify({
      "/": {
        layout: "Page",
        context: { message: "home" },
      },
      "/feed.xml": {
        layout: "Feed",
        context: { message: "feed" },
      },
      "/broken": {
        layout: "Broken",
        context: {},
      },
        }),
      );
      await writeFile(
        path.join(cwd, "renderer-plugin.ts"),
        `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Renders simple HTML/XML output for the Node dev-server test.",
  },
  init() {
    return {
      prepareContext({ route, url }) {
        return {
          context: {
            ...(route.context || {}),
            url,
          },
        };
      },
      renderLayout({ route, context, url }) {
        if (route.layout === "Broken") {
          throw new Error("Matched route failed to render");
        }

        if (url.endsWith(".xml")) {
          return \`<feed>\${context.message}</feed>\`;
        }

        return \`<html><body><h1>\${route.layout}</h1><p>\${context.message}</p></body></html>\`;
      },
    };
  },
};
`.trimStart(),
      );
      await writeFile(
        path.join(cwd, "assets-plugin.ts"),
        `
import * as path from "node:path";

export const plugin = {
  meta: {
    name: "test-assets-plugin",
    description: "Emits extra output files for the Node dev-server test.",
  },
  init({ cwd, outputDirectory }) {
    return {
      prepareBuild() {
        return [{
          type: "writeTextFile",
          payload: {
            outputDirectory,
            file: path.join("assets", "hello.txt"),
            data: "hello\\n",
          },
        }];
      },
      finishBuild() {
        return [{
          type: "copyFiles",
          payload: {
            inputDirectory: path.join(cwd, "public"),
            outputDirectory,
            outputPath: "copied",
          },
        }];
      },
    };
  },
};
`.trimStart(),
      );

      const server = await startDevServer({
        cwd,
        pluginDefinitions: [
          {
            path: path.resolve("routers/config-router/mod.ts"),
            options: {
              dataSourcesPath: "",
              emitAllRoutes: false,
              routesPath: "routes.json",
            },
            module: undefined as never,
          },
          { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
          { path: "./assets-plugin.ts", options: {}, module: undefined as never },
        ],
        port: 0,
      });

      try {
        const routeResponse = await fetch(server.url);
        const routeHtml = await routeResponse.text();
        const xmlResponse = await fetch(new URL("/feed.xml", server.url));
        const generatedAsset = await fetch(
          new URL("/assets/hello.txt", server.url),
        );
        const copiedAsset = await fetch(
          new URL("/copied/copied.txt", server.url),
        );
        const missingResponse = await fetch(
          new URL("/missing", server.url),
        );
        const devToolsProbeResponse = await fetch(
          new URL(
            "/.well-known/appspecific/com.chrome.devtools.json",
            server.url,
          ),
        );
        const brokenResponse = await fetch(new URL("/broken", server.url));

        assert.equal(routeResponse.status, 200);
        assert.equal(xmlResponse.status, 200);
        assert.equal(generatedAsset.status, 200);
        assert.equal(copiedAsset.status, 200);
        assert.equal(missingResponse.status, 404);
        assert.equal(devToolsProbeResponse.status, 404);
        assert.equal(brokenResponse.status, 500);
        assert.equal(
          routeResponse.headers.get("content-type"),
          "text/html; charset=utf-8",
        );
        assert.equal(
          xmlResponse.headers.get("content-type"),
          "text/xml; charset=utf-8",
        );
        assert.equal(
          generatedAsset.headers.get("content-type"),
          "text/plain; charset=utf-8",
        );
        assert.equal(
          missingResponse.headers.get("content-type"),
          "text/plain; charset=utf-8",
        );
        assert.match(routeHtml, /\/@vite\/client/);
        assert.match(routeHtml, /<h1>Page<\/h1>/);
        assert.equal(await xmlResponse.text(), "<feed>feed</feed>");
        assert.equal(await generatedAsset.text(), "hello\n");
        assert.equal(await copiedAsset.text(), "copied\n");
        assert.equal(
          await missingResponse.text(),
          "No matching route in /, /feed.xml, /broken.",
        );
        assert.equal(
          await devToolsProbeResponse.text(),
          "No matching route in /, /feed.xml, /broken.",
        );
      } finally {
        await server.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test(
  "gustwind-node reloads the runtime when loaded plugin modules change",
  { timeout: 30000 }, async (t) => {
    const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-dev-reload-"));
    const routerPluginPath = path.join(cwd, "router-plugin.ts");

    async function writeRouterPlugin(message: string) {
      await writeFile(
        routerPluginPath,
        `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies reloadable routes for the Node dev-server test.",
  },
  init() {
    const routes = {
      "/": {
        layout: "Page",
        context: { message: ${JSON.stringify(message)} },
      },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        return routes[url];
      },
    };
  },
};
`.trimStart(),
      );
    }

    try {
      await writeRouterPlugin("before reload");
      await writeFile(
        path.join(cwd, "renderer-plugin.ts"),
        `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Renders reloadable output for the Node dev-server test.",
  },
  init() {
    return {
      prepareContext({ route }) {
        return {
          context: route.context,
        };
      },
      renderLayout({ context }) {
        return \`<html><body><p>\${context.message}</p></body></html>\`;
      },
    };
  },
};
`.trimStart(),
      );

      const server = await startDevServer({
        cwd,
        pluginDefinitions: [
          { path: "./router-plugin.ts", options: {}, module: undefined as never },
          { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
        ],
        port: 0,
        watchPaths: [routerPluginPath],
      });

      try {
        assert.match(await fetchText(server.url), /before reload/);

        const failure = Promise.withResolvers<void>();
        const log = t.mock.method(console, "error", (message: unknown) => {
          // Other watched modules may still be reporting their initial events.
          if (/Failed to reload after editing .*router-plugin\.ts\./.test(String(message))) {
            failure.resolve();
          }
        });
        await writeFile(routerPluginPath, `export const plugin = {
          meta: { name: "broken-router", description: "fixture" },
          init() { throw new Error("invalid settings"); }
        };`);
        await failure.promise;
        const messages = log.mock.calls.map(({ arguments: args }) => args.join(" ")).join("\n");
        assert.match(messages, /broken-router.*Check its options/);
        assert.match(messages, /router-plugin\.ts.*save again.*invalid settings/);
        assert.match(await fetchText(server.url), /before reload/);
        await writeRouterPlugin("after reload");
        await waitForServerText(server.url, /after reload/);
      } finally {
        await server.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test(
  "gustwind-node serves route client scripts through Vite source entries in development",
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-node-dev-scripts-"));

    try {
      await mkdir(path.join(cwd, "site", "scripts"), { recursive: true });
      await writeFile(
        path.join(cwd, "site", "scripts", "hello.ts"),
        `console.log("hello from vite dev");\n`,
      );
      await writeFile(
        path.join(cwd, "router-plugin.ts"),
        `
export const plugin = {
  meta: {
    name: "test-router-plugin",
    description: "Supplies static routes for the Vite dev script test.",
  },
  init() {
    const routes = {
      "/": {
        layout: "Page",
        scripts: [{ name: "hello" }],
      },
    };

    return {
      getAllRoutes() {
        return { routes, tasks: [] };
      },
      matchRoute(url) {
        return routes[url];
      },
    };
  },
};
`.trimStart(),
      );
      await writeFile(
        path.join(cwd, "renderer-plugin.ts"),
        `
export const plugin = {
  meta: {
    name: "test-renderer-plugin",
    description: "Renders script tags for the Vite dev script test.",
  },
  init() {
    return {
      renderLayout({ context }) {
        const scripts = (context.scripts || []).map(({ src, type }) =>
          \`<script type="\${type}" src="\${src}"></script>\`
        ).join("");

        return \`<html><body>\${scripts}</body></html>\`;
      },
    };
  },
};
`.trimStart(),
      );

      const server = await startDevServer({
        cwd,
        pluginDefinitions: [
          { path: "./router-plugin.ts", options: {}, module: undefined as never },
          { path: path.resolve("plugins/script/mod.ts"), options: { scriptsPath: ["./site/scripts"] }, module: undefined as never },
          { path: "./renderer-plugin.ts", options: {}, module: undefined as never },
        ],
        port: 0,
      });

      try {
        const routeResponse = await fetch(server.url);
        const routeHtml = await routeResponse.text();

        assert.equal(routeResponse.status, 200);
        assert.match(routeHtml, /\/@vite\/client/);
        assert.match(routeHtml, /\/site\/scripts\/hello\.ts/);

        const scriptResponse = await fetch(
          new URL("/site/scripts/hello.ts", server.url),
        );
        const scriptBody = await scriptResponse.text();

        assert.equal(scriptResponse.status, 200);
        assert.match(scriptBody, /hello from vite dev/);
      } finally {
        await server.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

async function fetchText(url: string | URL) {
  const response = await fetch(url);

  return await response.text();
}

async function waitForServerText(url: string | URL, pattern: RegExp) {
  const started = Date.now();

  while (Date.now() - started < 20000) {
    const text = await fetchText(url);

    if (pattern.test(text)) {
      return;
    }

    await delay(50);
  }

  assert.fail(`Timed out waiting for ${pattern}`);
}
