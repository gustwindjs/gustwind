import assert from "node:assert/strict";
import { test } from "node:test";
import { createBuildCache } from "../gustwind-node/mod.ts";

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
