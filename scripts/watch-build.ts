import { fork, type ChildProcess } from "node:child_process";
import { watch } from "node:fs";
import { main } from "../gustwind-node/cliMain.ts";

// Keep Node's module cache for content edits only. Recycle the process between
// builds so a replacement never races an active output lock.
if (process.argv[2] === "--worker") {
  let builds = 0;
  process.on("message", async () => {
    const start = performance.now();
    let failed = false;
    try {
      failed = await main(["--build", "--output", "./build"]) !== 0;
    } catch (error) {
      console.error(error);
      failed = true;
    }
    console.log(`[watch] ${failed ? "failed" : "built"} in ${Math.round(performance.now() - start)} ms (pid ${process.pid})`);
    process.send?.({ recycle: failed || ++builds >= 50 || process.memoryUsage().rss > 512 * 1024 ** 2 });
  });
  process.on("disconnect", () => process.exit());
} else {
  let worker: ChildProcess | undefined;
  let busy = false;
  let stopping = false;
  let pending = true;
  let restart = false;
  let timer: NodeJS.Timeout | undefined;
  const ignored = /(^|[/\\])(?:\.git|\.gustwind|node_modules|build|reports|\.release|\.wrangler|\.netlify|test-results|playwright-report)(?:[/\\]|$)/;
  const watcher = watch(".", { recursive: true }, (_, filename) => {
    if (filename && ignored.test(filename)) return;
    if (!filename || !/\.(?:md|html|txt|css|svg|png|jpe?g|webp)$/i.test(filename)) restart = true;
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      run();
    }, 75);
  });

  function run() {
    if (busy || timer || !pending) return;
    if (restart && worker) {
      worker.disconnect();
      worker = undefined;
    }
    if (!worker) {
      const child = fork(import.meta.filename, ["--worker"]);
      worker = child;
      child.on("message", (message: { recycle: boolean }) => {
        busy = false;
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
        if (!stopping) console.error("[watch] worker exited; waiting for changes");
        run();
      });
    }
    restart = pending = false;
    busy = true;
    worker.send("build");
  }

  function stop() {
    stopping = true;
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
  run();
}
