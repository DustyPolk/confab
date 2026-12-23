#!/usr/bin/env node
// Workspace DO realtime fanout benchmark.
//
// Bundles scripts/bench/send-fanout-entry.ts against the Worker sources of one
// or more checkouts and runs each bundle in a fresh Node process, alternating
// checkouts run by run so machine noise hits every side equally. Every run
// seeds the same deterministic Workspace (200 Members by default, 50 Conversations, 50k
// Messages, 3k Mentions, an unread backlog), connects every Member over fake
// hibernatable sockets, and reports per-operation DO time and SQL statement
// counts. Every delivered frame and sidebar result is hashed; all runs must
// produce the same hash or the script exits non-zero.
//
// Usage:
//   node scripts/bench/send-fanout.mjs [--runs 5] [--compare <baseline-checkout>]
//                                      [--transcripts <dir>] [--json <file>]
//                                      [--profile-queries 1] [--analyze 1]
//                                      [--users 200]
//
// The "send+wake" rows send to #general while 20 bots wait there: new ones, which read what mentions
// them, and ones that read everything. Each covers the transaction, the publish, and the look of each
// bot that the Message is for.
// A checkout from before bots could read has nothing to wake there.
//
// `--analyze 1` runs ANALYZE after seeding. The Workspace DO never does, so
// the default (no statistics) is the production-like planner.
// `--profile-queries 1` prints each run's SQLite time per query and operation
// on stderr; the timing overhead inflates that run's numbers.
//
// `--compare` takes a second checkout (for example a `git worktree add` of the
// baseline commit); runs then alternate baseline, current, baseline, ...
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

const options = { runs: 5, compare: null, transcripts: null, json: null, "profile-queries": null, analyze: null, users: null };
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index].replace(/^--/, "");
  const value = process.argv[index + 1];
  if (!(key in options) || value === undefined) {
    console.error(`Unknown or incomplete option --${key}`);
    process.exit(2);
  }
  options[key] = key === "runs" ? Number(value) : key === "profile-queries" || key === "analyze" || key === "users" ? value : path.resolve(value);
}

const outDir = mkdtempSync(path.join(tmpdir(), "send-fanout-"));

async function bundleFor(checkout, name) {
  const srcPrefix = path.join(repoRoot, "src") + path.sep;
  const outfile = path.join(outDir, `${name}.mjs`);
  await build({
    entryPoints: [path.join(here, "send-fanout-entry.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile,
    logLevel: "error",
    plugins: [
      {
        name: "retarget-src",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^\.\.?\// }, (resolveArgs) => {
            const resolved = path.resolve(resolveArgs.resolveDir, resolveArgs.path);
            if (checkout === repoRoot || !resolved.startsWith(srcPrefix)) {
              return undefined;
            }
            const retargeted = path.join(checkout, "src", resolved.slice(srcPrefix.length));
            if (!existsSync(`${retargeted}.ts`)) {
              return { path: retargeted, namespace: "absent" };
            }
            return pluginBuild.resolve(`./${path.basename(retargeted)}`, {
              kind: resolveArgs.kind,
              resolveDir: path.dirname(retargeted),
            });
          });
          // A baseline from before a module existed. The entry checks for what it needs from it.
          pluginBuild.onLoad({ filter: /./, namespace: "absent" }, () => ({
            contents: "module.exports = {};",
          }));
        },
      },
    ],
  });
  return outfile;
}

const sides = [];
if (options.compare !== null) {
  sides.push({ name: "baseline", bundle: await bundleFor(options.compare, "baseline") });
}
sides.push({ name: "current", bundle: await bundleFor(repoRoot, "current") });

const results = [];
for (let run = 0; run < options.runs; run += 1) {
  for (const side of sides) {
    const runArgs = ["--label", side.name];
    for (const flag of ["profile-queries", "analyze", "users"]) {
      if (options[flag] !== null) {
        runArgs.push(`--${flag}`, options[flag]);
      }
    }
    if (options.transcripts !== null) {
      mkdirSync(options.transcripts, { recursive: true });
      runArgs.push("--transcript", path.join(options.transcripts, `${side.name}-${run}.txt`));
    }
    const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", side.bundle, ...runArgs], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (child.status !== 0) {
      console.error(child.stderr);
      process.exit(1);
    }
    if (options["profile-queries"] !== null) {
      process.stderr.write(`--- ${side.name} run ${run + 1} query profile\n${child.stderr}`);
    }
    const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
    results.push({ side: side.name, run, ...result });
    process.stderr.write(`run ${run + 1}/${options.runs} ${side.name}: send.fanout general ${result.summary["send.fanout general"].medianMs.toFixed(2)} ms\n`);
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

const labels = Object.keys(results[0].summary);
const report = { runs: options.runs, dataset: {}, sides: {}, plans: {}, transcripts: {} };
for (const side of sides) {
  const sideResults = results.filter((result) => result.side === side.name);
  const first = sideResults[0];
  report.dataset[side.name] = {
    sockets: first.sockets,
    generalMembers: first.generalMembers,
    midChannelMembers: first.midChannelMembers,
    messages: first.messages,
    mentions: first.mentions,
    failures: sideResults.reduce((sum, result) => sum + result.failures, 0),
  };
  report.plans[side.name] = first.plans;
  report.transcripts[side.name] = [...new Set(sideResults.map((result) => result.transcriptSha256))];
  report.sides[side.name] = {};
  for (const label of labels) {
    const perRun = sideResults.map((result) => result.summary[label].medianMs);
    report.sides[side.name][label] = {
      samplesPerRun: first.summary[label].n,
      medianMs: median(perRun),
      minMs: Math.min(...perRun),
      maxMs: Math.max(...perRun),
      statements: first.summary[label].medianStatements,
      maxStatements: first.summary[label].maxStatements,
    };
  }
}

const rows = [["operation", ...sides.flatMap((side) => [`${side.name} ms (median [range])`, `${side.name} stmts`])]];
for (const label of labels) {
  rows.push([
    label,
    ...sides.flatMap((side) => {
      const entry = report.sides[side.name][label];
      return [`${entry.medianMs.toFixed(3)} [${entry.minMs.toFixed(3)}-${entry.maxMs.toFixed(3)}]`, String(entry.statements)];
    }),
  ]);
}
const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
console.log(rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ")).join("\n"));
console.log(`\nruns per side: ${options.runs}; dataset: ${JSON.stringify(report.dataset[sides.at(-1).name])}`);
for (const side of sides) {
  console.log(`\nquery plans (${side.name}):`);
  for (const [name, plan] of Object.entries(report.plans[side.name])) {
    console.log(`  ${name}:\n    ${plan.join("\n    ")}`);
  }
}

const hashes = new Set(results.map((result) => result.transcriptSha256));
const failures = results.reduce((sum, result) => sum + result.failures, 0);
console.log(`\ndelivered-frame transcript sha256: ${[...hashes].join(", ")}`);
if (options.json !== null) {
  writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`);
}
if (hashes.size !== 1 || failures > 0) {
  console.error(`FAIL: ${hashes.size} distinct transcripts across runs, ${failures} failed operations`);
  process.exit(1);
}
console.log("OK: every run delivered identical frames and sidebar results");
