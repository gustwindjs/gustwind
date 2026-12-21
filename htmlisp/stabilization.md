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
- [ ] H05 Specify stable APIs and resolve language compatibility questions.
- [ ] H06 Verify the migration guide and standalone package in isolation.
- [ ] H07 Establish performance budgets and repeat the quality gate.
- [ ] H08 Verify a candidate tarball and hosted release dry run.
- [ ] H09 Publish to `next`, verify provenance and integrity, then promote
  a separately verified stable build to `latest`.
