import assert from "node:assert/strict";
import { test } from "node:test";
import { createBuildCache } from "../gustwind-node/mod.ts";
import {
  hashDependencyTasks,
  hashNormalizedDependencyTasks,
  normalizeDependencyTasks,
  type DependencyTask,
} from "./incrementalBuildCache.ts";

test("dependency normalization preserves canonical order and fingerprint", async () => {
  const cwd = process.cwd();
  const tasks: DependencyTask[] = [
    { type: "readTextFile", payload: { path: "./types.ts", type: "source" } },
    { type: "readTextFile", payload: { path: `${cwd}/types.ts`, type: "source" } },
    { type: "readTextFile", payload: { path: "README.md", type: "source" } },
  ];
  const canonical = normalizeDependencyTasks(tasks, cwd);
  assert.deepEqual(canonical.map(({ payload }) => payload.path), ["README.md", "types.ts"]);
  assert.deepEqual(normalizeDependencyTasks(tasks.toReversed(), cwd), canonical);
  assert.equal(
    await hashDependencyTasks(cwd, tasks),
    await hashNormalizedDependencyTasks(cwd, canonical),
  );
});

test("batch transforms snapshot before decoration and prune unused results", async () => {
  let archive: string | undefined;
  let writes = 0;
  const open = () =>
    createBuildCache<{ html: string }>({
      async read() {
        return archive;
      },
      async write(data) {
        archive = data;
        writes++;
      },
    });
  const first = await open();
  first.compute(["ab", "c"], () => ({ html: "a" })).html = "decorated";
  await first.computeAsync(["a", "bc"], async () => ({ html: "b" }));
  assert.deepEqual(await first.finish(), { hits: 0, misses: 2 });
  const warm = await open();
  const unexpected = () => assert.fail("unexpected render");
  assert.equal(warm.compute(["ab", "c"], unexpected).html, "a");
  assert.equal((await warm.computeAsync(["a", "bc"], unexpected)).html, "b");
  await warm.finish();
  assert.equal(writes, 1);
  const edited = await open();
  edited.compute(["ab", "c"], unexpected);
  edited.compute(["a", "new"], () => ({ html: "new" }));
  assert.deepEqual(await edited.finish(), { hits: 1, misses: 1 });
  const restored = await open();
  assert.throws(
    () => restored.compute(["a", "bc"], unexpected),
    /unexpected render/,
  );
});
