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
  eligible: boolean;
  incrementalCache?: IncrementalBuildCache;
  incrementalCacheSource?: IncrementalBuildCacheSource;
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
  eligible,
  incrementalCache,
  incrementalCacheSource,
  nextIncrementalCacheRoutes,
  outputDirectory,
  url,
}: RestoreRouteBuildFromCacheOptions) {
  const previousRouteCache = incrementalCache?.routes[url];

  if (!previousRouteCache) {
    return false;
  }

  if (eligible && incrementalCacheSource) {
    try {
      await restoreCachedOutputs(
        incrementalCacheSource,
        outputDirectory,
        previousRouteCache.outputPaths,
        previousRouteCache.outputMetadata,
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

  if (incrementalCacheSource?.kind !== "http") {
    await clearCachedOutputs(outputDirectory, previousRouteCache.outputPaths);
  }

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
