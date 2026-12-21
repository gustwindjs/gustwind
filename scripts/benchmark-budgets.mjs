import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const machine = [process.platform, process.arch, cpus()[0].model, process.version].join(" ");
const baseline = new URL("./benchmark-baseline.json", import.meta.url);
const calibrate = process.argv.includes("--calibrate");
const load = async (file) => JSON.parse(await readFile(file, "utf8"));
const reference = calibrate ? undefined : await load(baseline);
const names = ["Large fresh", "Large unchanged", "Single page", "Collection body", "Large HTTP restore"];
const samples = {};
function record(row) {
  for (const metric of ["wallMs", "peakRssMB", "transferBytes"]) {
    if (metric === "transferBytes" && row.name !== "Large HTTP restore") continue;
    assert.ok(row[metric] > 0, `${row.name}: missing ${metric}`);
    (samples[`${row.name}: ${metric}`] ??= []).push(row[metric]);
  }
}
const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
for (let i = 0; i < 5; i++) {
  run(process.cwd(), "scripts/benchmark-scenarios.ts");
  const rows = await load("reports/benchmark-scenarios.json");
  for (const name of names) record(rows.find((row) => row.name === name));
  const temp = await mkdtemp(join(tmpdir(), "gustwind-budget-"));
  try {
    // Keep the project's private asset caches out of cold measurements.
    for (const file of tracked) {
      await mkdir(join(temp, dirname(file)), { recursive: true });
      await copyFile(file, join(temp, file));
    }
    await symlink(resolve("node_modules"), join(temp, "node_modules"), "junction");
    const report = join(temp, "report.json");
    for (const phase of ["cold", "warm"]) {
      const start = performance.now();
      run(temp, "gustwind-node/cli.ts", "--benchmark", "--incremental", "--plugins", "plugins.release.json",
        "--output", join(temp, "dist"), "--benchmark-output", report);
      const wallMs = Math.round(performance.now() - start);
      const data = await load(report);
      assert.ok(data.routesBuilt + data.cacheHits > 0);
      assert.equal(phase === "cold" ? data.cacheHits : data.routesBuilt, 0, phase);
      record({ name: `Docs ${phase}`, wallMs, peakRssMB: Math.round(data.peakMemoryRssBytes / 1e6) });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
const limits = {};
const failures = [];
for (const [name, values] of Object.entries(samples)) {
  const [min, , median, , max] = values.toSorted((a, b) => a - b);
  const floor = name.endsWith("wallMs") ? 0.15 : name.endsWith("peakRssMB") ? 0.10 : 0.02;
  const limit = calibrate ? Math.ceil(median + Math.max(median * floor, 2 * (max - median)))
    : reference.limits[name]?.limit;
  assert.ok(limit, `No baseline for ${name}`);
  limits[name] = { min, median, max, limit };
  if (median > limit) failures.push(name);
}
console.log(machine);
console.table(limits);
if (calibrate) {
  await writeFile(baseline, JSON.stringify({ machine, limits }, null, 2) + "\n");
} else if (machine !== reference.machine) {
  console.warn(`Advisory only. Reference machine: ${reference.machine}`);
} else {
  assert.deepEqual(failures, [], "Median exceeded performance budget");
}
