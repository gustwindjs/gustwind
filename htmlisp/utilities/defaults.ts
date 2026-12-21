import release from "../version.json" with { type: "json" };

// Each npm bundle uses its own package version, including release candidates.
declare const __HTMLISP_V1__: boolean;
export const escapedByDefault = typeof __HTMLISP_V1__ === "undefined"
  ? !release.version.startsWith("0.")
  : __HTMLISP_V1__;
