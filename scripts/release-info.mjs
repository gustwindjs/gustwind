import { readFile } from "node:fs/promises";

// Last published commits before independent tags. HTMLisp 0.100.0's npm
// gitHead points to the repository's v0.141.0, not v0.100.0.
const legacyTags = { gustwind: "v0.182.0", htmlisp: "v0.141.0" };

export function previousReleaseTag({ name, tag, distTag }, revision, run) {
  // Follow main's release history, skipping the current tag on retries.
  // Stable notes cover the whole candidate cycle; preview notes are incremental.
  const previous = run("git", [
    "describe", "--tags", "--first-parent", "--abbrev=0",
    "--match", legacyTags[name], "--match", `${name}-v[0-9]*`,
    "--exclude", tag,
    ...(distTag === "latest" ? ["--exclude", `${name}-v*-*`] : []),
    revision,
  ]).trim();
  if (!previous) throw new Error(`Missing release history for ${name}`);
  return previous;
}

export async function releaseInfo(name, override) {
  if (name !== "gustwind" && name !== "htmlisp") {
    throw new Error(`Unknown package: ${name}`);
  }
  const source = name === "gustwind" ? "../package.json" : "../htmlisp/version.json";
  const version = override ?? JSON.parse(await readFile(new URL(source, import.meta.url), "utf8")).version;
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.test(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
  return {
    name,
    version,
    tag: `${name}-v${version}`,
    distTag: version.includes("-") ? "next" : "latest",
    tarball: `.release/${version}/${name}-${version}.tgz`,
    directory: `${name === "gustwind" ? "gustwind-node" : "htmlisp"}/npm`,
  };
}
