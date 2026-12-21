import type { Route } from "../../types.ts";

type Routes = Record<string, Route>;
type Entry = Omit<Route, "routes" | "parentDataSources"> & {
  routes?: Record<string, Entry>;
  parentDataSources?: Record<string, number>;
};

// Only encode references in parentDataSources. Arbitrary user data, including
// objects that look like references, passes through unchanged.
export function serializeRoutes(routes: Routes) {
  const ids = new Map<unknown, number>();
  const values: unknown[] = [];
  function reference(value: unknown) {
    let id = ids.get(value);
    if (id === undefined) {
      id = values.length;
      ids.set(value, id);
      values.push(value);
    }
    return id;
  }
  function encode(input: Routes): Record<string, Entry> {
    return Object.fromEntries(Object.entries(input).map(([key, route]) => {
      const { routes, parentDataSources, ...page } = route;
      return [key, {
        ...page,
        routes: routes && encode(routes),
        parentDataSources: parentDataSources && Object.fromEntries(
          Object.entries(parentDataSources).map(([name, value]) => [name, reference(value)]),
        ),
      }];
    }));
  }
  return JSON.stringify({ format: "gustwind-routes-v1", routes: encode(routes), values });
}

export function deserializeRoutes(json: string): Routes {
  const manifest = JSON.parse(json);
  if (manifest.format !== "gustwind-routes-v1") return manifest;
  function decode(input: Record<string, Entry>): Routes {
    return Object.fromEntries(Object.entries(input).map(([key, entry]) => {
      const { routes, parentDataSources, ...page } = entry;
      const route: Route = page;
      if (routes) route.routes = decode(routes);
      if (parentDataSources) {
        route.parentDataSources = Object.fromEntries(
          Object.entries(parentDataSources).map(([name, id]) => [name, manifest.values[id]]),
        );
      }
      return [key, route];
    }));
  }
  return decode(manifest.routes);
}
