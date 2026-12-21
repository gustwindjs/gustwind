import { readFile } from "node:fs/promises";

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
