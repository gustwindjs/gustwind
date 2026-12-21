# Standalone HTMLisp 1.0 checklist

- [x] H01 Bound parsing and check malformed markup at compilation.
- [x] H02 Exercise parser termination and renderer parity with generated inputs.
  The seeded corpus found a nonterminating final bare attribute. The scanner
  now leaves the cursor at EOF and the attribute loop checks forward progress.
- [x] H03 Audit escaping, dynamic names, raw values, components and slots.
  Candidate defaults escape text and attribute values. Explicit raw output,
  function component source and dynamic name selection require trusted input.
- [x] H04 Add component traces and prevent unbounded template recursion.
  HTMLisp errors include call sites without dumping context to the console.
  Utility exceptions pass through unchanged.
- [x] H05 Specify stable APIs and resolve language compatibility questions.
  The [guide](README.md) recommends aliases, explicit raw wrappers and
  fixed template sources. No syntax was deprecated: item fields and raw
  lookups remain compatible, and `noop` still provides local scope.
- [x] H06 Verify the migration guide and standalone package in isolation.
  Installed tests exercise the standalone package before Gustwind and then
  check the two packages together, including raw values in both directions.
- [x] H07 Establish performance budgets and repeat the quality gate.
  Candidate `1.0.0-rc.1` passed 675 Node and seven browser tests, the 23
  installed entry points and all 14 local benchmark checks on Node 26.15.1.
  The local release tarball passed a separate standalone installation and
  `node scripts/publish-release.mjs htmlisp` dry run.
- [x] H08 Verify a candidate tarball and hosted release dry run.
  [Hosted dry run](https://github.com/gustwindjs/gustwind/actions/runs/50883641535)
  matched a local archive on official Node 24.24.0 with 0644 file modes.
  The isolated archive and full macOS Node 24 installed-package checks passed.
  The maintainer authorized proceeding directly to stable without a soak.
- [x] H09 Publish standalone HTMLisp 1.0.0 to `latest`. npm rejected the
  candidate before publication. After configuring trusted publishing for
  `htmlisp`, the [stable workflow](https://github.com/gustwindjs/gustwind/actions/runs/50887679943)
  published directly from `9097eec4` as authorized. The runtime and declarations
  were byte-identical to the candidate. A clean `htmlisp@latest` install
  resolved to 1.0.0 and passed the standalone tests. The npm SHA-512 and
  [GitHub release asset](https://github.com/gustwindjs/gustwind/releases/tag/htmlisp-v1.0.0)
  SHA-256 matched the locally reproduced archive. `npm audit signatures`
  verified registry signatures and attestations for HTMLisp and `entities`.
  [Provenance transparency log](https://search.sigstore.dev/?logIndex=4530769765).
  All nine [release CI jobs](https://github.com/gustwindjs/gustwind/actions/runs/50887652752)
  passed after retrying an unassigned macOS runner.
