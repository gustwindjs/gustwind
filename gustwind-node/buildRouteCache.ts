import {
  clearCachedOutputs,
  hashRouteFingerprint,
  recordOutputMetadata,
  validateCachedOutputs,
  restoreCachedOutputs,
} from "../utilities/incrementalBuildCache.ts";
import type { Route } from "../types.ts";
import type {
  IncrementalBuildCache,
  IncrementalBuildCacheSource,
  IncrementalBuildRouteCacheEntry,
} from "../utilities/incrementalBuildCache.ts";

type RestoreRouteBuildFromCacheOptions = {
  cwd: string;
  globalFingerprint: string | null;
  incrementalCache?: IncrementalBuildCache;
  incrementalCacheEnabled: boolean;
  incrementalCacheSource?: IncrementalBuildCacheSource;
  matchedRoute: Route;
  nextIncrementalCacheRoutes: Record<string, IncrementalBuildRouteCacheEntry>;
  outputDirectory: string;
  url: string;
};

type UpdateRouteBuildCacheOptions = {
  noindex: boolean;
  reads?: IncrementalBuildRouteCacheEntry["reads"];
  cwd: string;
  dependencyTasks: IncrementalBuildRouteCacheEntry["dependencyTasks"];
  globalFingerprint: string | null;
  incrementalCacheEnabled: boolean;
  matchedRoute: Route;
  nextIncrementalCacheRoutes: Record<string, IncrementalBuildRouteCacheEntry>;
  outputDirectory: string;
  outputs: Map<string, string | Uint8Array>;
  url: string;
};

async function restoreRouteBuildFromCache({
  cwd,
  globalFingerprint,
  incrementalCache,
  incrementalCacheEnabled,
  incrementalCacheSource,
  matchedRoute,
  nextIncrementalCacheRoutes,
  outputDirectory,
  url,
}: RestoreRouteBuildFromCacheOptions) {
  const previousRouteCache = incrementalCache?.routes[url];

  if (!previousRouteCache) {
    return false;
  }

  const previousRouteFingerprint = await hashRouteFingerprint(
    cwd,
    globalFingerprint,
    matchedRoute,
    previousRouteCache.dependencyTasks,
  );

  if (
    incrementalCacheEnabled && incrementalCacheSource &&
    previousRouteFingerprint === previousRouteCache.fingerprint
  ) {
    try {
      await restoreCachedOutputs(
        incrementalCacheSource,
        outputDirectory,
        previousRouteCache.outputPaths,
      );
      nextIncrementalCacheRoutes[url] = await validateCachedOutputs(
        outputDirectory, previousRouteCache, incrementalCacheSource,
      );
    } catch {
      await clearCachedOutputs(outputDirectory, previousRouteCache.outputPaths);
      return false;
    }

    return true;
  }

  await clearCachedOutputs(outputDirectory, previousRouteCache.outputPaths);

  return false;
}

async function updateRouteBuildCache({
  noindex,
  reads,
  cwd,
  dependencyTasks,
  globalFingerprint,
  incrementalCacheEnabled,
  matchedRoute,
  nextIncrementalCacheRoutes,
  outputDirectory,
  outputs,
  url,
}: UpdateRouteBuildCacheOptions) {
  if (!incrementalCacheEnabled) {
    return;
  }

  const fingerprint = await hashRouteFingerprint(
    cwd,
    globalFingerprint,
    matchedRoute,
    dependencyTasks,
  );

  if (fingerprint) {
    nextIncrementalCacheRoutes[url] = {
      noindex,
      reads,
      dependencyTasks,
      fingerprint,
      outputPaths: [...outputs.keys()],
      outputMetadata: await recordOutputMetadata(outputDirectory, outputs),
    };
  }
}

export { restoreRouteBuildFromCache, updateRouteBuildCache };
