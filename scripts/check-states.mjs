#!/usr/bin/env node
// Vendored from the fix-implicit-states skill. Used by `npm run check:states`.
// Model-check a TypeScript model or a TLA+ spec with `tla` (https://github.com/aidenybai/tla-ts)
// and print one shortest counterexample per violated property.
//
//   node check.mjs order.model.ts
//   node check.mjs Order.tla                    reads Order.cfg from the same folder
//   node check.mjs Order.tla -config Other.cfg  extra arguments go to `tla` unchanged
//
// The whole state space is explored (`-continue`), so a single run reports every violated
// invariant, action property and temporal property, plus deadlocks. The first trace the
// breadth-first search finds for a property is a shortest one; later ones are counted, not printed.
//
// Properties whose names start with `probe` are reachability probes. A probe claims a state
// is never reached, and it is supposed to FAIL: the trace that breaks it proves the model can
// get there. A probe that holds means the state is unreachable, which is reported as a problem.
//
// Before each run it asks npm for the newest `tla` release:
//   - No `tla` installed in the project: runs the newest release with `npx`.
//   - `tla` installed in the project (node_modules/.bin/tla, searched upwards from the spec):
//     runs that one, and prints the update command if a newer release exists. It never
//     changes the project's dependencies itself.
//   - TLA_VERSION=x.y.z pins a version and skips the lookup.
//   - npm unreachable: falls back to FALLBACK_VERSION, the last release this script was tested with.
//
// Exit status: 0 nothing violated and every probe reached, 1 findings, 2 the checker failed.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const FALLBACK_VERSION = "0.0.10";
const [file, ...extra] = process.argv.slice(2);
if (!file || file.startsWith("-")) {
  console.error("usage: node check.mjs <model.ts|Spec.tla> [tla options]");
  process.exit(2);
}
const spec = resolve(file);
if (!existsSync(spec)) {
  console.error(`check.mjs: no such file: ${spec}`);
  process.exit(2);
}
const isTla = extname(spec) === ".tla";

const findLocalBinary = () => {
  for (let dir = dirname(spec); ; dir = dirname(dir)) {
    const binary = join(dir, "node_modules", ".bin", "tla");
    if (existsSync(binary)) return binary;
    if (dir === dirname(dir)) return undefined;
  }
};

// The probes this run should see violated: declared in the model, or listed in the config.
const declaredProbes = () => {
  if (!isTla) {
    const source = readFileSync(spec, "utf8");
    return [...source.matchAll(/export\s+(?:const|function)\s+(probe\w*)/gi)].map((m) => m[1]);
  }
  const index = extra.indexOf("-config");
  const config = index >= 0 ? resolve(extra[index + 1]) : spec.replace(/\.tla$/, ".cfg");
  if (!existsSync(config)) return [];
  const text = readFileSync(config, "utf8").replace(/\(\*[\s\S]*?\*\)/g, " ").replace(/\\\*.*/g, "");
  return [...new Set(text.match(/\bprobe\w*/gi) ?? [])];
};

const HEADERS = [
  [/^Error: Invariant (\S+) is violated/, "invariant"],
  [/^Error: Action property (\S+) is violated/, "action property"],
  [/^Error: Temporal property (\S+) was violated/, "temporal property"],
  [/^Error: Temporal properties were violated/, "temporal property"],
  [/^Error: Deadlock reached/, "deadlock"],
];
const TRACE_LINE = /^(State \d+:|\/\\ |Back to state|Error: The (behavior up to this point is|following behavior constitutes a counter-example):?|\s|$)/;
const isProbe = (name) => /^probe/i.test(name ?? "");

const getLatestVersion = () => {
  try {
    const version = execFileSync("npm", ["view", "tla", "version"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^\d+\.\d+\.\d+/.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
};

const getLocalVersion = (binary) => {
  try {
    const manifest = join(dirname(dirname(binary)), "tla", "package.json");
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  } catch {
    return undefined;
  }
};

const local = findLocalBinary();
const pinned = process.env.TLA_VERSION;
const latest = pinned ? undefined : getLatestVersion();
let version;
let versionNote;
if (local) {
  version = getLocalVersion(local) ?? "unknown version";
  versionNote = "installed in the project";
  if (latest && latest !== version) {
    versionNote += `. UPDATE AVAILABLE: ${latest}. Update with \`npm i -D tla@${latest}\` (or the project's package manager), then rerun`;
  } else if (latest) versionNote += ", up to date";
} else if (pinned) {
  version = pinned;
  versionNote = "pinned by TLA_VERSION";
} else if (latest) {
  version = latest;
  versionNote = "newest release";
} else {
  version = FALLBACK_VERSION;
  versionNote = "could not reach npm to check for updates; using the last tested release";
}
const [command, prefix] = local ? [local, []] : ["npx", ["--yes", `tla@${version}`]];
const child = spawn(command, [...prefix, basename(spec), "-continue", "-noGenerateSpecTE", ...extra], {
  cwd: dirname(spec),
  stdio: ["ignore", "pipe", "pipe"],
});

const findings = new Map(); // key -> { kind, name, lines, count }
const other = []; // errors that aren't property violations: parse errors, evaluation errors
let current;
let isFailing = false;
const failure = [];
let stats = "";
let depth = "";

const onLine = (raw) => {
  // TypeScript models report positions in generated code, which mean nothing to the reader.
  const line = raw.replace(/ line \d+, col \d+ to line \d+, col \d+ of module ProgramCode/, "");
  const header = HEADERS.find(([pattern]) => pattern.test(line));
  if (header) {
    const name = line.match(header[0])[1];
    const key = `${header[1]} ${name ?? ""}`;
    const seen = findings.get(key);
    if (seen) {
      seen.count += 1;
      current = { lines: [] }; // swallow the repeat's trace
    } else {
      current = { kind: header[1], name, lines: [], count: 1 };
      findings.set(key, current);
    }
    return;
  }
  if (current && TRACE_LINE.test(line)) {
    if (!line.startsWith("Error:") && !(line === "" && current.lines.at(-1) === "")) current.lines.push(line);
    return;
  }
  current = undefined;
  const counts = line.match(/^\d+ states generated, (\d+) distinct states found/);
  if (counts) stats = `${counts[1]} distinct states`;
  const depthMatch = line.match(/depth of the complete state graph search is (\d+)/);
  if (depthMatch) depth = `, depth ${depthMatch[1]}`;
  if (/^Warning: The stuttering/.test(line)) other.push(line);
  // Anything else that starts with an error is the checker failing, not a property failing.
  // Keep the lines that explain it, without the states that follow.
  if (/^\w*Error: /.test(line)) isFailing = true;
  if (isFailing && failure.length < 12 && line !== "" && !/^(State \d+:|\/\\ |\w+ = )/.test(line)) {
    failure.push(line.slice(0, 400));
  }
};

createInterface({ input: child.stdout }).on("line", onLine);
const stderr = [];
createInterface({ input: child.stderr }).on("line", (line) => {
  if (!line.startsWith("npm warn")) stderr.push(line);
});

child.on("error", (error) => {
  console.error(`check.mjs: could not run ${command}: ${error.message}`);
  process.exit(2);
});

child.on("close", (code) => {
  const isFinished = [0, 11, 12, 13].includes(code);
  const real = [...findings.values()].filter((finding) => !isProbe(finding.name));
  const reached = new Map(
    [...findings.values()].filter((finding) => isProbe(finding.name)).map((f) => [f.name.toLowerCase(), f]),
  );
  const probes = declaredProbes();
  const unreached = isFinished ? probes.filter((name) => !reached.has(name.toLowerCase())) : [];

  console.log(`tla ${version} (${versionNote})`);
  console.log(`${basename(spec)}: ${stats || "no state count"}${depth}`);
  for (const finding of real) {
    const title = finding.kind === "deadlock" ? "DEADLOCK  a reachable state has no enabled action" : `VIOLATED  ${finding.kind} ${finding.name ?? ""}`;
    const repeats = finding.count > 1 ? `  (${finding.count} violating states; shortest trace shown)` : "";
    console.log(`\n${title}${repeats}\n${finding.lines.join("\n").trim()}`);
  }
  if (probes.length > 0) console.log("");
  for (const name of probes) {
    const hit = reached.get(name.toLowerCase());
    if (hit) {
      const steps = hit.lines.filter((line) => /^State \d+:/.test(line)).length;
      console.log(`REACHABLE    ${name}  (${steps} states)`);
    } else if (isFinished) {
      console.log(`UNREACHABLE  ${name}  the model never gets there: dead code, or the model is wrong`);
    }
  }
  const stuttering = other.some((line) => line.startsWith("Warning: The stuttering"));
  if (stuttering) {
    console.log("\nNote: a temporal counterexample ends in stuttering. Either nothing forces the next step in the real system (a real bug), or the model is missing fairness on an action that is guaranteed to happen.");
  }
  if (!isFinished) {
    console.log(`\nCHECKER ERROR (exit ${code})`);
    console.log([...failure, ...stderr].join("\n") || "no output");
    process.exit(2);
  }
  if (real.length === 0 && unreached.length === 0) console.log("\nPASS  no property violated");
  process.exit(real.length === 0 && unreached.length === 0 ? 0 : 1);
});
