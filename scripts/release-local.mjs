import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { prepublish } from "../version.ts";
import { releaseInfo } from "./release-info.mjs";

const rootDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const [target = "gustwind", override] = process.argv.slice(2);
// Preserve the original `release:local -- <version>` Gustwind command.
const { name, version, directory, tarball } = /^\d/.test(target)
  ? await releaseInfo("gustwind", target)
  : await releaseInfo(target, override);

if (!await prepublish(version)) {
  console.error(`Prepublish checks rejected version "${version}".`);
  process.exit(1);
}

const releaseArtifactsDirectory = path.join(rootDirectory, ".release", version);

await mkdir(releaseArtifactsDirectory, { recursive: true });

if (name === "gustwind") await runNodeScript("./gustwind-node/cli.ts", [
  "--build",
  "--cache-archive",
  "--output",
  "./build",
  "--plugins",
  "./plugins.release.json",
]);

await runNodeScript("./scripts/build-npm-package.mjs", [name, version]);
const cwd = path.join(rootDirectory, directory);
await runNpmPack(cwd);
await cp(path.join(cwd, path.basename(tarball)), path.join(rootDirectory, tarball));
console.log(`Packed ${name}@${version}: ${tarball}`);

async function runNodeScript(scriptPath, args) {
  await runCommand(process.execPath, [scriptPath, ...args], {
    cwd: rootDirectory,
  });
}

async function runNpmPack(cwd) {
  const cacheDirectory = path.join(cwd, ".npm");
  await mkdir(cacheDirectory, { recursive: true });

  await runCommand("npm", ["pack", "--json"], {
    cwd,
    env: {
      ...process.env,
      HOME: cwd,
      npm_config_cache: cacheDirectory,
    },
  });
}

async function runCommand(command, args, options = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? rootDirectory,
      env: options.env ?? process.env,
      stdio: "inherit",
    });

    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${command} ${args.join(" ")} failed with exit code ${code}`));
    });
  });
}
