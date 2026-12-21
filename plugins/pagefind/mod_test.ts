import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createIndexCache } from "../../gustwind-node/indexCache.ts";
import { fingerprint } from "../../utilities/buildCache.ts";
import { getCachedIndex } from "./indexCache.ts";

test("Pagefind reuses unchanged HTML, repairs files and invalidates on content, membership and UI changes", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "gustwind-pagefind-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const out = path.join(cwd, "dist");
  const bundle = path.join(out, "pagefind");
  await mkdir(bundle, { recursive: true });
  let calls = 0;
  async function build(ui = false, expectFastPath = false) {
    const cache = createIndexCache(cwd, out);
    const { files, recordOutputs } = await getCachedIndex(cwd, out, ui, cache.forTasks([]), async () => {
      calls++;
      return ["pagefind.js", calls === 1 ? "index.pf" : "updated.pf"].map((file) =>
        ({ path: file, content: Buffer.from(file) })
      );
    });
    for (const file of files) await writeFile(path.join(bundle, file.path), file.content);
    if (expectFastPath) assert.equal(recordOutputs, undefined);
    await recordOutputs?.();
    await cache.save();
    return files.map(({ path }) => path);
  }
  const page = path.join(out, "index.html");
  await writeFile(page, "one");
  await build();
  assert.deepEqual(await build(false, true), []);
  await rm(path.join(bundle, "pagefind.js"));
  assert.deepEqual(await build(), ["pagefind.js"]);
  await writeFile(path.join(bundle, "index.pf"), "corrupt!");
  assert.deepEqual(await build(), ["index.pf"]);
  assert.equal(calls, 1);
  assert.deepEqual(await build(false, true), []);
  await writeFile(page, "two");
  await build();
  assert.equal(calls, 2);
  await assert.rejects(stat(path.join(bundle, "index.pf")), { code: "ENOENT" });
  await writeFile(path.join(out, "copied.html"), "copy");
  await build();
  assert.equal(calls, 3);
  await rm(page);
  await build();
  assert.equal(calls, 4);
  await build(true);
  assert.equal(calls, 5);
  await writeFile(path.join(cwd, ".gustwind/pagefind", fingerprint(out) + ".bin"), "truncated");
  await build(true);
  assert.equal(calls, 6);
});
