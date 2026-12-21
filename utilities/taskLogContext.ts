import { AsyncLocalStorage } from "node:async_hooks";
import type { BuildWorkerEvent, WorkerTasks as Tasks } from "../types.ts";

// Independently bundled plugins and the CLI must share the active task log.
const storageKey = Symbol.for("gustwind.taskLog.v1");
const shared = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<Tasks> };
const taskLogStorage = shared[storageKey] ??= new AsyncLocalStorage<Tasks>();

async function runWithTaskLog<T>(fn: () => Promise<T>) {
  const tasks: Tasks = [];
  const result = await taskLogStorage.run(tasks, fn);

  return { result, tasks };
}

function recordTask(globalTasks: Tasks, task: BuildWorkerEvent) {
  const activeTasks = taskLogStorage.getStore();

  if (activeTasks) {
    activeTasks.push(task);
    return;
  }

  globalTasks.push(task);
}

function memoizeWithTaskLog<T>(globalTasks: Tasks, fn: (key: string) => Promise<T>) {
  const cache = new Map<string, Promise<{ result: T; tasks: Tasks }>>();
  return async (key: string) => {
    let pending = cache.get(key);
    if (!pending) {
      pending = runWithTaskLog(() => fn(key)).catch((error) => {
        cache.delete(key);
        throw error;
      });
      cache.set(key, pending);
    }
    const { result, tasks } = await pending;
    for (const task of tasks) recordTask(globalTasks, task);
    return result;
  };
}

export { memoizeWithTaskLog, recordTask, runWithTaskLog };
