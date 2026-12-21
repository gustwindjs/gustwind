import { fork, type ChildProcess } from "node:child_process";
import { watch } from "node:fs";
import { createInterface } from "node:readline";
import { main } from "../gustwind-node/cliMain.ts";
import { createWatchedModuleIndex, ignoredWatchPath } from "../gustwind-node/indexCache.ts";

// Keep Node's module cache for content edits only. Recycle the process between
// builds so a replacement never races an active output lock.
if (process.argv[2] === "--worker") {
  let builds = 0;
  const runWithIndex = createWatchedModuleIndex(process.cwd());
  process.on("message", async () => {
    const start = performance.now();
    let failed = false;
    try {
      failed = await runWithIndex(() => main(["--build", "--output", "./build"])) !== 0;
    } catch (error) {
      console.error(error);
      failed = true;
    }
    console.log(`[watch] ${failed ? "failed" : "built"} in ${Math.round(performance.now() - start)} ms (pid ${process.pid})`);
    process.send?.({ failed, recycle: failed || ++builds >= 50 || process.memoryUsage().rss > 512 * 1024 ** 2 });
  });
  process.on("disconnect", () => process.exit());
} else {
  let worker: ChildProcess | undefined;
  let busy = false;
  let stopping = false;
  const session = process.argv[2] === "--session";
  const commands: string[] = [];
  let ended = false;
  let pending = !session;
  let restart = false;
  let timer: NodeJS.Timeout | undefined;
  const watcher = watch(".", { recursive: true }, (_, filename) => {
    if (filename && ignoredWatchPath.test(filename)) return;
    if (!filename || !/\.(?:md|html|txt|css|svg|png|jpe?g|webp)$/i.test(filename)) restart = true;
    if (session) return;
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      run();
    }, 75);
  });

  function run() {
    if (busy || timer || stopping) return;
    if (session) {
      if (!commands.length) {
        if (ended) stop();
        return;
      }
      if (commands.shift() === "restart") restart = true;
    } else if (!pending) return;
    if (restart && worker) {
      worker.disconnect();
      worker = undefined;
    }
    if (!worker) {
      const child = fork(import.meta.filename, ["--worker"]);
      worker = child;
      child.on("message", (message: { recycle: boolean; failed?: boolean }) => {
        busy = false;
        if (session && message.failed) process.exitCode = 1;
        if (message.recycle) {
          child.disconnect();
          worker = undefined;
        }
        run();
      });
      child.on("exit", () => {
        if (child !== worker) return;
        worker = undefined;
        busy = false;
        if (!stopping) {
          if (session) process.exitCode = 1;
          console.error("[watch] worker exited; waiting for changes");
        }
        run();
      });
    }
    restart = pending = false;
    busy = true;
    worker.send("build");
  }

  function stop() {
    stopping = true;
    input?.close();
    watcher.close();
    clearTimeout(timer);
    pending = false;
    if (worker?.connected && !busy) worker.disconnect();
    else if (worker) worker.once("message", () => {
      if (worker?.connected) worker.disconnect();
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const input = session ? createInterface({ input: process.stdin }) : undefined;
  if (input) {
    console.log("[session] Enter or build: build, restart: reload and build, quit: finish");
    input.on("line", (line) => {
      const command = line.trim() || "build";
      if (ended) return;
      if (command === "quit") return input.close();
      if (command !== "build" && command !== "restart") {
        console.error("[session] Expected build, restart or quit");
        process.exitCode = 1;
        return;
      }
      commands.push(command);
      run();
    });
    input.on("close", () => {
      ended = true;
      run();
    });
  }
  run();
}
