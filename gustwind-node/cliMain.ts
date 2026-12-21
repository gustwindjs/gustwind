import * as path from "node:path";
import process from "node:process";
import { readFile, writeFile } from "node:fs/promises";
import { VERSION } from "../version.ts";
import type { BuildNodeResult as BuildResult, BuildProgressEvent } from "./build.ts";
import { evaluatePluginsDefinition } from "../utilities/evaluatePluginsDefinition.ts";
import { formatRouteDiagnostics } from "../utilities/buildBenchmark.ts";

type CliArgs = {
  clean: boolean;
  bundlePlugins: boolean;
  cacheArchive: boolean;
  benchmark: boolean;
  benchmarkOutput: string;
  build: boolean;
  cacheFrom: string;
  develop: boolean;
  diagnoseRoutes: boolean;
  diagnosticsTop: number;
  help: boolean;
  input: string;
  incremental?: boolean;
  memoizeDataSources: boolean;
  output: string;
  port: number;
  progress: boolean;
  plugins: string;
  routeConcurrency?: number;
  serve: boolean;
  validate: boolean;
  version: boolean;
};
type CliArgsReader = {
  next(): string;
  nextValue(errorMessage: string): string;
  hasNext(): boolean;
};
type CliOptionDefinition =
  | { kind: "boolean"; field: BooleanCliArg }
  | { kind: "build" }
  | { kind: "benchmark" }
  | { kind: "diagnoseRoutes" }
  | { kind: "disableIncremental" }
  | { kind: "integer"; field: IntegerCliArg; missing: string; label: string }
  | { kind: "port"; missing: string }
  | { kind: "string"; field: StringCliArg; missing: string };
type BooleanCliArg =
  | "clean"
  | "bundlePlugins"
  | "cacheArchive"
  | "incremental"
  | "develop"
  | "help"
  | "memoizeDataSources"
  | "progress"
  | "serve"
  | "validate"
  | "version";
type IntegerCliArg = "diagnosticsTop" | "routeConcurrency";
type StringCliArg =
  | "benchmarkOutput"
  | "cacheFrom"
  | "input"
  | "output"
  | "plugins";
type CloseableServer = {
  close(): Promise<void> | void;
  url: string;
};
type CliExecutionContext = {
  timings?: Record<string, number>;
  args: CliArgs;
  cwd: string;
  pluginsPath: string;
  readPluginDefinitions(): Promise<
    Awaited<ReturnType<typeof evaluatePluginsDefinition>>
  >;
};
type CliCommand = {
  matches(args: CliArgs): boolean;
  run(context: CliExecutionContext): Promise<number>;
};
type BuildProgressReporter = (event: BuildProgressEvent) => void;

const PROGRESS_BAR_WIDTH = 20;
const PROGRESS_REPORT_INTERVAL_PERCENT = 5;

function usage() {
  console.log(`
Build:   gustwind --build [--output <directory>] [--plugins <path>] [--validate] [--cache-from <directory-or-url>] [--no-incremental] [--route-concurrency <count>] [--memoize-data-sources]
Benchmark: gustwind --benchmark [--output <directory>] [--plugins <path>] [--benchmark-output <file>] [--route-concurrency <count>] [--memoize-data-sources]
Diagnose: gustwind --diagnose-routes [--output <directory>] [--plugins <path>] [--diagnostics-top <count>] [--route-concurrency <count>] [--memoize-data-sources]
Develop: gustwind --develop [--port <port>] [--plugins <path>]
Serve:   gustwind --serve [--input <directory>] [--port <port>]
Validate: gustwind --validate [--input <directory>]

Options:
  -B, --benchmark      Builds the project and writes benchmark metrics as JSON.
  --benchmark-output   Benchmark output path (default: ./benchmark-results.json).
  -b, --build          Builds the project.
  --cache-archive      Compress incremental outputs for publishing with the site.
  --bundle-plugins     Precompile and cache local plugins for incremental builds.
  --cache-from         Previous build directory or published site URL to reuse cached route output from (default: output directory).
  -d, --develop        Runs the Node development server.
  --diagnose-routes    Builds the project and prints the slowest route timings.
  --diagnostics-top    Number of routes to show in --diagnose-routes output (default: 5).
  -s, --serve          Serves a static build directory.
  -i, --input          Input directory for --serve (default: ./build).
  --memoize-data-sources
                       Reuses identical data-source calls during one build.
  --incremental        Enables incremental route reuse during benchmarks.
  --clean              Clear output first, then build a fresh cache.
  --no-incremental     Clear output and build without an incremental cache.
  --progress           Prints bounded route build progress checkpoints.
  -P, --plugins        Plugins definition path (default: plugins.json).
  -o, --output         Build output directory (default: ./build).
  -p, --port           Development server port (default: 3000).
  --route-concurrency  Max number of routes to build in parallel (default: available CPUs - 1).
  -V, --validate       Validates generated HTML. With --build, validates the output after build.
  -v, --version        Shows the version number.
  -h, --help           Shows the help message.
`.trim());
}

async function main(cliArgs: string[]): Promise<number> {
  const entry = performance.now();
  const args = parseArgs(cliArgs);

  const immediateResult = runImmediateCommand(args);

  if (immediateResult !== undefined) {
    return immediateResult;
  }

  const cliContext = createCliExecutionContext(args);
  if (args.benchmark) cliContext.timings = { processToMain: entry };
  const command = getCliCommand(args);

  return command.run(cliContext);
}

function runImmediateCommand(args: CliArgs) {
  if (args.version) {
    console.log(`gustwind@${VERSION}\nnode@${process.version}`);
    return 0;
  }

  if (shouldShowUsage(args)) {
    usage();
    return 0;
  }
}

function shouldShowUsage(args: CliArgs) {
  return args.help || !hasCliAction(args);
}

function hasCliAction(args: CliArgs) {
  return [
    args.benchmark,
    args.build,
    args.develop,
    args.diagnoseRoutes,
    args.serve,
    args.validate,
  ].some(Boolean);
}

function createCliExecutionContext(args: CliArgs): CliExecutionContext {
  const cwd = process.cwd();
  const pluginsPath = path.resolve(cwd, args.plugins);

  return {
    args,
    cwd,
    pluginsPath,
    readPluginDefinitions: async () => {
      try {
        const definition = JSON.parse(await readFile(pluginsPath, "utf8"));
        if (!Array.isArray(definition?.plugins)) throw new Error("Expected a plugins array");
        for (const [index, plugin] of definition.plugins.entries()) {
          if (typeof plugin?.path !== "string" || !plugin.path.trim()) {
            throw new Error(`Expected a nonempty path in plugins[${index}]`);
          }
        }
        return evaluatePluginsDefinition(definition);
      } catch (cause) {
        throw new Error(`Cannot load ${pluginsPath}. Check the JSON and plugin paths: ${String(cause)}`, { cause });
      }
    },
  };
}

async function runDevelop(
  { args, cwd, pluginsPath, readPluginDefinitions }: CliExecutionContext,
) {
  const { startDevServer } = await import("./dev.ts");
  const server = await startDevServer({
    cwd,
    pluginDefinitions: readPluginDefinitions,
    port: args.port,
    watchPaths: [pluginsPath],
  });

  return waitForServer(server, `Serving at ${server.url}`);
}

async function runServe({ args, cwd }: CliExecutionContext) {
  const { startStaticServer } = await import("./serve.ts");
  const server = await startStaticServer({
    cwd,
    input: args.input,
    port: args.port,
  });

  return waitForServer(server, `Serving static files at ${server.url}`);
}

function isValidateOnly(args: CliArgs) {
  return args.validate && !args.build;
}

function getCliCommand(args: CliArgs) {
  const command = CLI_COMMANDS.find(({ matches }) => matches(args));

  if (!command) {
    throw new Error("No CLI command matched parsed arguments");
  }

  return command;
}

async function runValidateOnly({ args, cwd }: CliExecutionContext) {
  const inputPath = path.resolve(cwd, args.input);
  const { validateHtmlDirectory } = await import("../utilities/htmlValidation.ts");
  const { filesValidated } = await validateHtmlDirectory(inputPath);

  console.log(`Validated ${filesValidated} HTML files in ${inputPath}.`);

  return 0;
}

async function runBuild(
  { args, cwd, readPluginDefinitions, timings }: CliExecutionContext,
) {
  const start = performance.now();
  if (timings) timings.parseAndDispatch = start - timings.processToMain;
  async function measure<T>(name: string, pending: Promise<T>) {
    const result = await pending;
    if (timings) timings[name] = performance.now() - start;
    return result;
  }
  const [{ buildNode }, evaluatedPluginsDefinition] = await Promise.all([
    measure("buildImport", import("./build.ts")),
    measure("pluginConfiguration", readPluginDefinitions()),
  ]);
  const collectBenchmark = args.benchmark || args.diagnoseRoutes;

  return buildNode({
    cwd,
    cacheFrom: args.cacheFrom || args.output,
    cacheArchive: args.cacheArchive,
    bundlePlugins: args.bundlePlugins,
    collectBenchmark,
    clean: args.clean,
    incremental: args.incremental,
    memoizeDataSources: args.memoizeDataSources,
    outputDirectory: args.output,
    onProgress: args.progress ? createBuildProgressReporter() : undefined,
    pluginDefinitions: evaluatedPluginsDefinition,
    routeConcurrency: args.routeConcurrency,
    validateOutput: args.validate,
  });
}

function createBuildProgressReporter(): BuildProgressReporter {
  let lastReportedBucket = 0;

  return (event) => {
    const bucket = getBuildProgressBucket(event);

    if (bucket <= lastReportedBucket && event.completedRoutes < event.totalRoutes) {
      return;
    }

    lastReportedBucket = bucket;
    reportBuildProgress(event, bucket);
  };
}

function getBuildProgressBucket(event: BuildProgressEvent) {
  if (event.totalRoutes <= 0) {
    return 100;
  }

  const percent = Math.floor(event.completedRoutes / event.totalRoutes * 100);

  if (event.completedRoutes >= event.totalRoutes) {
    return 100;
  }

  return Math.floor(percent / PROGRESS_REPORT_INTERVAL_PERCENT) *
    PROGRESS_REPORT_INTERVAL_PERCENT;
}

function reportBuildProgress(event: BuildProgressEvent, percent: number) {
  const progressBar = createProgressBar(percent);

  console.log(
    `Build progress: [${progressBar}] ${percent}% ${event.completedRoutes}/${event.totalRoutes} routes (${event.routesBuilt} rebuilt, ${event.cacheHits} reused).`,
  );
}

function createProgressBar(percent: number) {
  const completed = Math.round(percent / 100 * PROGRESS_BAR_WIDTH);

  return `${"#".repeat(completed)}${"-".repeat(PROGRESS_BAR_WIDTH - completed)}`;
}

function getBuildIncrementalMode(args: CliArgs, collectBenchmark: boolean) {
  return args.incremental ?? !collectBenchmark;
}

async function runBuildCommand(cliContext: CliExecutionContext) {
  const buildResult = await runBuild(cliContext);
  await reportBuildResult(cliContext, buildResult);

  return 0;
}

const CLI_COMMANDS: CliCommand[] = [
  { matches: (args) => args.develop, run: runDevelop },
  { matches: (args) => args.serve, run: runServe },
  { matches: isValidateOnly, run: runValidateOnly },
  { matches: (args) => args.build, run: runBuildCommand },
];

async function reportBuildResult(
  cliContext: CliExecutionContext,
  buildResult: BuildResult,
) {
  reportValidation(cliContext, buildResult);
  reportBuildSummary(cliContext, buildResult);
  await writeBenchmarkResult(cliContext, buildResult);
  reportRouteDiagnostics(cliContext, buildResult);
}

function reportValidation(
  { args, cwd }: CliExecutionContext,
  buildResult: BuildResult,
) {
  if (args.validate && buildResult?.validation) {
    console.log(
      `Validated ${buildResult.validation.filesValidated} HTML files in ${
        path.resolve(cwd, args.output)
      }.`,
    );
  }
}

function reportBuildSummary(
  { args }: CliExecutionContext,
  buildResult: BuildResult,
) {
  if (!shouldReportBuildSummary(args, buildResult)) {
    return;
  }

  console.log(createBuildSummaryMessage(args, buildResult));
}

function shouldReportBuildSummary(args: CliArgs, buildResult: BuildResult) {
  return args.build && !args.benchmark &&
    typeof buildResult?.routesBuilt === "number";
}

function createBuildSummaryMessage(args: CliArgs, buildResult: BuildResult) {
  if (!getBuildIncrementalMode(args, args.benchmark || args.diagnoseRoutes)) {
    return `Full build rebuilt ${buildResult.routesBuilt} routes.`;
  }

  return `Incremental build reused ${
    buildResult.cacheHits || 0
  } routes and rebuilt ${buildResult.routesBuilt}.`;
}

async function writeBenchmarkResult(
  { args, cwd, timings }: CliExecutionContext,
  buildResult: BuildResult,
) {
  if (args.benchmark && buildResult?.benchmark) {
    const benchmarkOutputPath = path.resolve(cwd, args.benchmarkOutput);

    await writeFile(
      benchmarkOutputPath,
      JSON.stringify({
        ...buildResult.benchmark,
        cliTimingsMs: Object.fromEntries(Object.entries({
          ...timings, ...buildResult.setupTimingsMs, processToReport: performance.now(),
        }).map(([name, value]) => [name, Number(value.toFixed(3))])),
        cacheHits: buildResult.cacheHits,
      }, null, 2) + "\n",
    );
    console.log(
      `Benchmarked ${buildResult.benchmark.routesBuilt} routes in ${buildResult.benchmark.totalDurationMs}ms. Results written to ${benchmarkOutputPath}.`,
    );
  }
}

function reportRouteDiagnostics(
  { args }: CliExecutionContext,
  buildResult: BuildResult,
) {
  if (args.diagnoseRoutes && buildResult?.benchmark) {
    formatRouteDiagnostics(buildResult.benchmark, args.diagnosticsTop).lines
      .forEach((line) => console.log(line));
  }
}

async function waitForServer(
  server: CloseableServer,
  message: string,
): Promise<number> {
  const stop = async () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    await server.close();
    process.exitCode = 0;
  };
  const onSigint = () => void stop();
  const onSigterm = () => void stop();

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  console.log(message);
  await new Promise<void>(() => undefined);

  return 0;
}

function parseArgs(cliArgs: string[]): CliArgs {
  const ret = createDefaultCliArgs();
  const reader = createCliArgsReader(cliArgs);

  while (reader.hasNext()) {
    const arg = reader.next();
    const parseOption = CLI_OPTION_PARSERS[arg];

    if (!parseOption) {
      throw new Error(`Unknown argument ${arg}`);
    }

    applyCliOption(ret, reader, parseOption);
  }

  return ret;
}

function createDefaultCliArgs(): CliArgs {
  return {
    benchmark: false,
    benchmarkOutput: "./benchmark-results.json",
    build: false,
    cacheFrom: "",
    cacheArchive: false,
    clean: false,
    bundlePlugins: false,
    develop: false,
    diagnoseRoutes: false,
    diagnosticsTop: 5,
    help: false,
    input: "./build",
    memoizeDataSources: false,
    output: "./build",
    port: 3000,
    progress: false,
    plugins: "plugins.json",
    routeConcurrency: undefined,
    serve: false,
    validate: false,
    version: false,
  };
}

function createCliArgsReader(cliArgs: string[]): CliArgsReader {
  let index = 0;

  return {
    hasNext: () => index < cliArgs.length,
    next: () => cliArgs[index++],
    nextValue: (errorMessage: string) => {
      const value = cliArgs[index++];

      if (!value) {
        throw new Error(errorMessage);
      }

      return value;
    },
  };
}

const CLI_OPTION_PARSERS: Record<string, CliOptionDefinition> = {
  "-b": { kind: "build" },
  "--build": { kind: "build" },
  "-B": { kind: "benchmark" },
  "--benchmark": { kind: "benchmark" },
  "--diagnose-routes": { kind: "diagnoseRoutes" },
  "--diagnostics-top": {
    kind: "integer",
    field: "diagnosticsTop",
    missing: "Missing diagnostics top count",
    label: "diagnostics top count",
  },
  "--cache-from": {
    kind: "string",
    field: "cacheFrom",
    missing: "Missing cache source",
  },
  "-d": { kind: "boolean", field: "develop" },
  "--develop": { kind: "boolean", field: "develop" },
  "--memoize-data-sources": { kind: "boolean", field: "memoizeDataSources" },
  "--cache-archive": { kind: "boolean", field: "cacheArchive" },
  "--clean": { kind: "boolean", field: "clean" },
  "--bundle-plugins": { kind: "boolean", field: "bundlePlugins" },
  "-s": { kind: "boolean", field: "serve" },
  "--serve": { kind: "boolean", field: "serve" },
  "-h": { kind: "boolean", field: "help" },
  "--help": { kind: "boolean", field: "help" },
  "-i": { kind: "string", field: "input", missing: "Missing input directory" },
  "--input": {
    kind: "string",
    field: "input",
    missing: "Missing input directory",
  },
  "--no-incremental": { kind: "disableIncremental" },
  "--incremental": { kind: "boolean", field: "incremental" },
  "-p": { kind: "port", missing: "Missing port" },
  "--port": { kind: "port", missing: "Missing port" },
  "--progress": { kind: "boolean", field: "progress" },
  "--route-concurrency": {
    kind: "integer",
    field: "routeConcurrency",
    missing: "Missing route concurrency",
    label: "route concurrency",
  },
  "-v": { kind: "boolean", field: "version" },
  "--version": { kind: "boolean", field: "version" },
  "-V": { kind: "boolean", field: "validate" },
  "--validate": { kind: "boolean", field: "validate" },
  "-o": {
    kind: "string",
    field: "output",
    missing: "Missing output directory",
  },
  "--output": {
    kind: "string",
    field: "output",
    missing: "Missing output directory",
  },
  "--benchmark-output": {
    kind: "string",
    field: "benchmarkOutput",
    missing: "Missing benchmark output path",
  },
  "-P": {
    kind: "string",
    field: "plugins",
    missing: "Missing plugins definition path",
  },
  "--plugins": {
    kind: "string",
    field: "plugins",
    missing: "Missing plugins definition path",
  },
};

function applyCliOption(
  args: CliArgs,
  reader: CliArgsReader,
  option: CliOptionDefinition,
) {
  CLI_OPTION_APPLIERS[option.kind](args, reader, option);
}

const CLI_OPTION_APPLIERS: Record<
  CliOptionDefinition["kind"],
  (
    args: CliArgs,
    reader: CliArgsReader,
    option: CliOptionDefinition,
  ) => void
> = {
  benchmark: applyBenchmarkOption,
  boolean: applyBooleanOption,
  build: applyBuildOption,
  diagnoseRoutes: applyRouteDiagnosticsOption,
  disableIncremental: applyDisableIncrementalOption,
  integer: applyIntegerOption,
  port: applyPortOption,
  string: applyStringOption,
};

function applyBooleanOption(_args: CliArgs, _reader: CliArgsReader, option: CliOptionDefinition) {
  const { field } = option as Extract<CliOptionDefinition, { kind: "boolean" }>;

  _args[field] = true;
}

function applyBuildOption(args: CliArgs) {
  args.build = true;
}

function applyBenchmarkOption(args: CliArgs) {
  args.benchmark = true;
  args.build = true;
}

function applyRouteDiagnosticsOption(args: CliArgs) {
  args.diagnoseRoutes = true;
  args.build = true;
}

function applyDisableIncrementalOption(args: CliArgs) {
  args.incremental = false;
}

function applyIntegerOption(args: CliArgs, reader: CliArgsReader, option: CliOptionDefinition) {
  const { field, label, missing } = option as Extract<
    CliOptionDefinition,
    { kind: "integer" }
  >;

  args[field] = parsePositiveInteger(reader.nextValue(missing), label);
}

function applyPortOption(args: CliArgs, reader: CliArgsReader, option: CliOptionDefinition) {
  const { missing } = option as Extract<CliOptionDefinition, { kind: "port" }>;

  args.port = parsePort(reader.nextValue(missing));
}

function applyStringOption(args: CliArgs, reader: CliArgsReader, option: CliOptionDefinition) {
  const { field, missing } = option as Extract<
    CliOptionDefinition,
    { kind: "string" }
  >;

  args[field] = reader.nextValue(missing);
}

function parsePort(value: string) {
  const port = Number(value);

  if (!Number.isInteger(port) || port < 0) {
    throw new Error(`Invalid port ${value}`);
  }

  return port;
}

function parsePositiveInteger(value: string, label: string) {
  const ret = Number(value);

  if (!Number.isInteger(ret) || ret <= 0) {
    throw new Error(`Invalid ${label} ${value}`);
  }

  return ret;
}

function runCli() {
  void main(process.argv.slice(2)).then(
    (ret) => {
      process.exitCode = ret;
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}

export { createBuildProgressReporter, main, runCli };
