import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { previousReleaseTag, releaseInfo } from "./release-info.mjs";

export async function publishRelease(info, env, run, request = fetch) {
  const { name, version, tag, distTag, tarball } = info;
  const id = `${name}@${version}`;
  const args = ["publish", tarball, "--access", "public", "--tag", distTag];
  if (env.CONFIRM && (env.CONFIRM !== id || env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" || !env.GITHUB_SHA || !env.GITHUB_REPOSITORY)) {
    throw new Error(`Publication requires a main workflow dispatch confirming ${id}`);
  }

  const bytes = await readFile(tarball);
  const manifest = JSON.parse(run("tar", ["-xOf", tarball, "package/package.json"]));
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error(`Unexpected package in ${tarball}; expected ${id}`);
  }
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const asset = basename(tarball);
  const registry = await request(`https://registry.npmjs.org/${name}/${version}`);
  if (!registry.ok && registry.status !== 404) {
    throw new Error(`npm registry lookup failed: ${registry.status}`);
  }
  const matches = registry.ok && (await registry.json()).dist.integrity === integrity;
  const revision = env.GITHUB_SHA || "HEAD";
  const previous = previousReleaseTag(info, revision, run);
  console.log(`Release notes: ${previous}..${revision}`);
  if (!env.CONFIRM) {
    console.log(`Dry run for ${id} (${tag}): ${integrity}`);
    if (!registry.ok) run("npm", [...args, "--dry-run"]);
    else console.log(matches ? "Already published with identical bytes." :
      "Already published with different bytes. A new release requires a version bump.");
    return;
  }
  if (registry.ok && !matches) {
    throw new Error(`${id} is already published with different bytes. Check the original release commit.`);
  }

  const ref = `refs/tags/${tag}`;
  if (run("git", ["tag", "--list", tag]).trim() &&
    run("git", ["rev-parse", `${ref}^{commit}`]).trim() !== env.GITHUB_SHA) {
    throw new Error(`Tag ${tag} belongs to another commit`);
  }
  const release = await request(
    `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases/tags/${tag}`,
    { headers: { Authorization: `Bearer ${env.GH_TOKEN}` } },
  );
  let uploaded = false;
  if (release.ok) {
    const existing = (await release.json()).assets.find((item) => item.name === asset);
    if (existing && existing.digest !== "sha256:" + createHash("sha256").update(bytes).digest("hex")) {
      throw new Error(`Cannot verify existing GitHub asset ${asset}`);
    }
    uploaded = Boolean(existing);
  } else if (release.status !== 404) {
    throw new Error(`GitHub release lookup failed: ${release.status}`);
  }

  if (!registry.ok) run("npm", [...args, "--provenance"]);
  if (!release.ok) {
    run("gh", ["release", "create", tag, tarball, "--target", env.GITHUB_SHA,
      "--title", id, "--generate-notes", "--notes-start-tag", previous,
      ...(distTag === "next" ? ["--prerelease"] : []),
      ...(name === "htmlisp" ? ["--latest=false"] : [])]);
  } else if (!uploaded) {
    run("gh", ["release", "upload", tag, tarball]);
  } else {
    console.log(`GitHub release ${tag} already contains ${asset}`);
  }
}

if (import.meta.main) {
  const info = await releaseInfo(process.argv[2]);
  await publishRelease(info, process.env, (command, args) =>
    execFileSync(command, args, {
      stdio: command === "git" || command === "tar" ? "pipe" : "inherit", encoding: "utf8",
    })
  );
}
