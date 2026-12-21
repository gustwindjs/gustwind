export {
  withDependencyCache,
  CACHE_MANIFEST_PATH,
  clearIncrementalBuildCache,
  clearCachedOutputs,
  hashDependencyTasks,
  hashNormalizedDependencyTasks,
  hashRouteFingerprint,
  normalizeDependencyTasks,
  recordOutputMetadata,
  validateCachedOutputs,
  readIncrementalBuildCache,
  removeDeletedRouteOutputs,
  restoreIncrementalBuildCacheArchive,
  restoreCachedOutputs,
  toRelativeOutputPath,
  writeIncrementalBuildCache,
} from "./incrementalBuildCacheCore.ts";
export type {
  DependencyTask,
  IncrementalBuildCache,
  IncrementalBuildRouteCacheEntry,
  IncrementalBuildCacheSource,
} from "./incrementalBuildCacheCore.ts";
