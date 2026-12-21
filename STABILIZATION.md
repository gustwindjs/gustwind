# Gustwind 1.0 stabilization

The goal is to let a site or plugin upgrade within 1.x without unexpected
changes to documented behavior. Work through one issue at a time. Check an
item only when its acceptance criteria are met, and record the evidence here
or link to it. Product decisions below are proposals until agreed.

## Release infrastructure

- [x] **S01 — Restore CI.** The [0.182.0 CI run](https://github.com/gustwindjs/gustwind/actions/runs/50835442296)
  failed before any jobs ran. Restored the missing action repository names
  and verified both pins against upstream tags. `actionlint` 1.7.12 and
  `npm run quality:gate` passed locally (632 Node tests, seven browser tests).
  Updated `.nvmrc` to 24.24.0 for cssnano's Node requirement.
  [GitHub CI passed on Linux at 9054e174](https://github.com/gustwindjs/gustwind/actions/runs/50837192939).
- [x] **S02 — Make publication deliberate and recoverable.** The
  [release run](https://github.com/gustwindjs/gustwind/actions/runs/50835442193)
  also failed before any jobs ran. Gustwind 0.182.0 was published manually.
  Decision: release Gustwind and HTMLisp independently. The manual workflow
  defaults to a dry run. [DEV.md](DEV.md) covers trusted publishing and recovery.
  Package tests simulate repeat runs, partial publication and mismatched bytes.
  At `a15e8c2e`, [CI](https://github.com/gustwindjs/gustwind/actions/runs/50838203645)
  and both GitHub dry runs passed:
  [Gustwind 0.182.0](https://github.com/gustwindjs/gustwind/actions/runs/50838220028)
  and [HTMLisp 0.100.0](https://github.com/gustwindjs/gustwind/actions/runs/50838220159).
  Both builds differed from the existing npm tarballs. Neither was published.
  Gustwind release evidence is in the candidate record below. The independent
  [HTMLisp 1.0.0 release](https://github.com/gustwindjs/gustwind/releases/tag/htmlisp-v1.0.0)
  includes migration notes and a changelog from `v0.141.0`. See the
  [standalone checklist](htmlisp/stabilization.md) for registry installation,
  integrity and provenance checks.
- [x] **S03 — Resolve version and tag history.** Preserved `v1.0.0` at
  `f58d5c0e` (2026-06-03). On 2026-12-21 neither npm package listed `1.0.0`
  or a 1.0.0 candidate. Recheck at release time. [Tag policy](DEV.md#tags-and-release-notes):
  use `gustwind-v<version>` and `htmlisp-v<version>`; `-rc.1` and subsequent
  candidates use `next`. `npm run test:node:package` covers legacy baselines,
  interleaved releases, candidate and stable changelog ranges, and retries.

## Public contracts

- [x] **S04 — Inventory the supported surface.** The [1.x compatibility policy](PUBLIC_API.md)
  classifies the CLI, npm exports, types and plugin options. Checked 22 Gustwind
  paths, the standalone HTMLisp entry and 33 CLI spellings. Declaration gaps
  are listed for S05–S06. SSR, edge adapters and plugin messaging are stable
  targets. Support Node 24 and 26 LTS. Deprecated APIs may be removed at
  the next major release.
- [x] **S05 — Verify the installed package and types.** `npm run test:installed`
  passed on macOS with Node 26.15.1. Both tarballs installed outside the
  checkout. Checked 23 entry points against `scripts/package-exports.json`,
  strict TypeScript usage, CLI version, a custom renderer, static output,
  SSR, worker response and standalone HTMLisp. [All nine CI jobs passed
  at c7b6b2de](https://github.com/gustwindjs/gustwind/actions/runs/50841508275):
  the quality gate, Node 24.x and 26.x on Linux, macOS and Windows, and
  Node 24.15.0 and 26.0.0 on Linux.
- [x] **S06 — Specify plugin behavior.** [Dependency and messaging rules](DEV.md#plugin-dependencies-and-messages)
  cover required and optional dependencies, cycles, duplicate names, concurrent
  broadcasts and ordered replies. `gustwind-utilities/plugins_test.ts` covers
  serial and parallel initialization, SSR, and transitive `afterWrite` ordering.
  [Route and cleanup tests](gustwind-utilities/plugins_test.ts) cover duplicate
  URLs, one provider per render hook and reverse dependency cleanup on failure.
  The [plugin guide](DEV.md#writing-a-plugin) documents task ordering and typed
  messages. `npm run test:installed` checks the built-in option types and
  compiles and runs a custom message provider and consumer outside the checkout.
  Local quality gate: 645 Node tests and seven browser tests passed.
- [x] **S07 — Specify HTMLisp.** The [HTMLisp guide](htmlisp/README.md)
  documents expression scope, props, children, slots, iteration, visibility,
  utility arguments, escaping, trusted HTML, errors and package compatibility.
  `npm run test:installed` runs the five executable examples and checks
  utility, component and error behavior in both renderers of both tarballs.
  `renderErrors_test.ts` covers nested async utilities and thrown errors.
  `npm run test:installed -- --candidate` verifies the 1.0 escaping default,
  explicit overrides and trusted markup using local candidate tarballs.

## Build and development reliability

- [x] **S08 — Compare incremental builds with clean builds.** The
  [differential test](gustwind-node/equivalence_test.ts) passed seeds 182,
  42 and 2026. Each run compares cold, warm and 11 edited output trees,
  including search, images, scripts and CSS. The quality gate runs seed 182.
  [Reproduction and normalization](DEV.md#comparing-clean-and-incremental-builds).
- [x] **S09 — Test recovery and ownership.** `build_test.ts` covers malformed
  and missing manifests, interrupted staging, overlapping output locks,
  validation rollback, remote fallback and edited retired routes. `buildCaches_test.ts`
  covers generated file ownership and plugin removal. `watchBuild_test.ts` checks
  manual restart after an unwatched external module changes. Nonempty output
  without a usable local manifest requires explicit cleanup. `benchmark_test.ts`
  checks refusal, `--clean` recovery and subsequent warm reuse.
- [x] **S10 — Set performance regression budgets.** [Five-run measurements](scripts/benchmark-baseline.json)
  cover the documentation site, large builds, single edits, collections, RSS
  and HTTP transfer size. [Budget checks](DEV.md#performance-regression-budgets)
  compare medians locally; CI checks deterministic work separately.
- [x] **S11 — Improve diagnostics and development recovery.** CLI configuration,
  component lookup, data source and plugin initialization failures identify the
  relevant input and suggest a fix. `dev_test.ts` verifies that a failed reload
  leaves the last working page available and the next edit repairs preview
  without a restart. Local gate: 652 Node tests and seven browser tests passed.

## Adoption and release candidate

- [x] **S12 — Test onboarding.** Both READMEs link to the [first site](examples/first-site/README.md).
  Installed tests build minimal, Markdown and production variants with styling,
  search, sitemap and social images. A fresh temporary npm install using the
  published release, three builds, local static serving and a Chromium search
  took about four seconds with a warm npm cache. This is a technical smoke
  test; first-time reader time and external hosting were not measured.
  Keep the copyable project instead of adding a starter command for now:
  the old GitHub template at `53ccb44e` targets Deno and Gustwind 0.77.2.
- [x] **S13 — Validate real migrations.** Build Gustwind's own site and two
  external sites, Jster and SurviveJS, with the candidate. [Migration trials](MIGRATIONS.md)
  record revisions, package versions, preview and production build results,
  output differences and migration steps. [Jster #25](https://github.com/jsterlibs/website-v2/pull/25)
  and [SurviveJS #22](https://github.com/survivejs/website-v3/pull/22) passed
  their hosted checks and merged with maintainer approval. Both sites retain
  the published 0.x dependency until a candidate is available.
- [x] **S14 — Run the release candidate.** Freeze the stable surface, publish
  migration notes and a candidate, and verify real-site use. The maintainer
  waived the initial four-week window for `1.0.0-rc.1` as recorded below.
  Restart the four-week window if the stable API changes. Require green
  release checks and no unresolved critical correctness or data-loss issues.
  Record the final go/no-go decision and maintenance commitments.
  `gustwind@1.0.0-rc.1` has a [GitHub prerelease](https://github.com/gustwindjs/gustwind/releases/tag/gustwind-v1.0.0-rc.1). The [frozen API](PUBLIC_API.md)
  and [migration guide](MIGRATIONS.md) cover the public task types and removed
  internal exports. Standalone HTMLisp remains independent.

### Candidate record

- 2026-12-21: after configuring npm trusted publishing, the authorized
  [release retry](https://github.com/gustwindjs/gustwind/actions/runs/50864061436/attempts/2)
  reported success for `gustwind@1.0.0-rc.1` on `next` and recorded
  [signed provenance](https://search.sigstore.dev/?logIndex=4529689028).
  `gustwind-v1.0.0-rc.1` points to `e3afb5d5675e293436b2f1c17e64b76e8355f27e`.
  The generated notes link to the comparison from `v0.182.0`. The attached
  tarball matches the [hosted dry run](https://github.com/gustwindjs/gustwind/actions/runs/50858383146):
  `sha512-PZh9hZCnSS6JXkhcbjlI0F5hqctHo5gRynSFsRYOry/tDE5egY2GGLNFCQgoPp13z21LHw6zOlrX8dYT1BP8ow==`.
  The downloaded npm tarball has the same SHA-512. npm resolves `next` to
  `1.0.0-rc.1` and `latest` to `0.182.0`. The Sigstore certificate identifies
  `release.yml` on `main` and contains the release commit.
- Real use began 2026-12-21 with `gustwind@1.0.0-rc.1` in the Jster and
  SurviveJS site builds (local Node 26.15.1). [Jster #26](https://github.com/jsterlibs/website-v2/pull/26)
  merged as `4f2ec32` and [SurviveJS #23](https://github.com/survivejs/website-v3/pull/23)
  as `190d7ef` after hosted checks passed. See the [candidate comparison](MIGRATIONS.md#published-candidate-comparison-2026-12-21)
  for escaping and rebuild fixes. All 820 normalized HTML documents matched.
- 2026-12-21: the maintainer accepted the Pagefind ranking changes and
  subpixel CSS differences on SurviveJS. With the baseline stylesheet,
  all seven differing screenshots matched exactly. This satisfies the
  maintainer's condition for skipping the initial four-week observation
  window for the unchanged candidate.
- 2026-12-21: the maintainer opted to proceed with `gustwind@1.0.0` under
  the [Node support, compatibility and deprecation commitments](PUBLIC_API.md).
  Both production builds passed. The four live SurviveJS feeds and sitemap
  parsed successfully. No critical correctness or data-loss issues are known.
  [All nine CI jobs](https://github.com/gustwindjs/gustwind/actions/runs/50870401310)
  and the [hosted dry run](https://github.com/gustwindjs/gustwind/actions/runs/50870419937)
  passed at `00c057b98fc9a3b5c26bb5704aefccfca56b0b57`.
- 2026-12-21: [published](https://github.com/gustwindjs/gustwind/actions/runs/50874285056)
  [gustwind@1.0.0](https://www.npmjs.com/package/gustwind/v/1.0.0) to `latest`.
  `next` remains `1.0.0-rc.1`. The [GitHub release](https://github.com/gustwindjs/gustwind/releases/tag/gustwind-v1.0.0)
  and [npm provenance](https://registry.npmjs.org/-/npm/v1/attestations/gustwind@1.0.0)
  identify the tested commit. Both downloaded tarballs matched the hosted dry run:
  `sha512-FY2dgMsRGLE2R3QoW0rrNb1qGyN5pyLJ3aEdY9lyC4KlFtD9p+tpvNyaJvbXlniuiJym0h0gKXoOgspnImA8vw==`.
  Release notes cover the full range from `v0.182.0`. Historical `v1.0.0`
  still resolves to `f58d5c0e`.

New rendering engines, hydration, distributed builds and additional platforms
can be evaluated independently of these release criteria.
