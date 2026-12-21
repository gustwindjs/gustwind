# HTMLisp performance, 2026-12-21

## What to use

Keep template strings stable. Supply changing data as context or props so
the renderer can reuse the parsed tree. For a fixed template held by an
application, `compile` keeps it available beyond cache eviction. Avoid
constructing template source from user input: data bindings preserve the
distinction between text and executable template expressions.

Use the async renderer if a component or utility may return a promise.
Synchronous expressions in the async renderer no longer require a separate
promise per node. Async siblings still run concurrently and produce output
in source order. No syntax was deprecated.

The parser caches up to 512 templates (1,048,576 UTF-16 code units total)
and 2,048 expressions (262,144 code units total) per loaded module. Entries
larger than a quarter of the respective budget bypass caching. These limits
bound source size and entry count, not the exact heap size of parsed objects.
Static subtrees cache markup separately for escaped and unescaped renders.
Caller-supplied mutable ASTs bypass these optimizations.

## Measurement

For candidate checks run `npm run benchmark:htmlisp -- --check` on an idle
machine comparable to the baseline. In either mode the median limits in
µs/render are static 0.5, bindings 2.5, component 5, loop 18, nested 29,
escaping 7 and unique 2.2. The retained heap limit is 2 MiB per sample.
Investigate repeatable failures with three runs before shipping. These
local budgets allow for timing variance and are unsuitable for shared CI.

On macOS with Node 26.15.1, compare source revision `6f56da44` (Gustwind
1.0.0 runtime) with `4eeafffe`. Run the same `scripts/benchmark-htmlisp.mjs`
from the latter revision in both checkouts with `node --expose-gc`. The
current checkout also supports `npm run benchmark:htmlisp`. Alternate the
order across three runs. Each run warms up one batch, then reports the
median of five batches. Numbers below are medians across the three runs,
in microseconds per render. Async cases use the promise API with synchronous
data; they do not simulate network or disk latency.

| Case | Sync before | Sync after | Async before | Async after |
| --- | ---: | ---: | ---: | ---: |
| Repeated static navigation | 2.96 | 0.04 | 4.13 | 0.14 |
| Card with three bindings | 5.34 | 1.10 | 8.02 | 1.08 |
| Card as a component | 6.99 | 2.18 | 10.08 | 2.14 |
| 32-item loop | 33.61 | 8.02 | 60.11 | 8.52 |
| 32-item loop with nested utility calls | 37.56 | 12.92 | 77.72 | 13.57 |
| Escape-heavy text | 12.51 | 3.33 | 13.12 | 3.26 |
| Unique template each time | 0.91 | 0.80 | 1.60 | 0.89 |

The original cache keyed each parse by a new character generator. Its
retained heap growth after 25,000 repeated static sync renders was 38.24 MiB.
With bounded source keys it was 0.09 MiB. Heap measurements use forced GC
before and after each five-batch sample and vary with the runtime.

## Site comparison

Use isolated copies of Jster `4f2ec32` and SurviveJS `190d7ef` with the same
content, book manuscripts, image metadata and Node version. Compare the
local 1.0.0 tarball with a locally packed Gustwind build from `4eeafffe`.
Run `npm run build` three times per site and version in alternating order,
starting each run without `build` or `.gustwind`. Timings include site
scripts, asset generation and search. No production site was changed.

| Site | Stable median | Optimized median | Files compared |
| --- | ---: | ---: | ---: |
| Jster | 8.12 s | 7.66 s | 5,300 |
| SurviveJS | 4.02 s | 2.94 s | 1,547 |

All twelve builds matched their site baseline by relative path and bytes,
excluding internal `.gustwind` files, Jster's `built` meta tag and its Atom
feed update timestamp. The measurements cover these local inputs only.
For Jster the smallest observed difference between paired runs was 0.02 s;
use more trials before treating the median as a performance budget.
