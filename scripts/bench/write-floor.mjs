#!/usr/bin/env node
// Write-path cost versus Conversation size.
//
// Seeds one Workspace per size whose #general Conversation holds that many
// Messages (Threads, Tombstones, Mentions, Reactions, Thread participants, an
// unread backlog), straight into the bench Durable Object's own SQLite file.
// Then times every write path (send, Reply, Reaction add/remove, edit, edit
// that removes a Mention, delete Reply/root, Conversation and Thread mark
// read) as the Workspace DO runs it: domain transaction plus Realtime Hub
// publish to 60 connected Members.
//
// Two hosts run the same workload (scripts/bench/write-floor/workload.ts):
//   node     node:sqlite, timed in process.
//   workerd  a bench Durable Object in the pinned workerd binary on real
//            ctx.storage.sql, one operation per request, timed from outside
//            (workerd freezes clocks during synchronous work; `noop` is the
//            request floor). Reports rows read from workerd's cursors.
//
// Every run starts from a fresh copy of the seeded file. Runs alternate
// baseline and current run by run. Every operation's result and delivered
// frames are hashed; all runs of one size must agree or the script exits 1.
//
// Usage:
//   node scripts/bench/write-floor.mjs [--sizes 10000,100000,600000] [--runs 5]
//        [--hosts node,workerd] [--compare <baseline-checkout>] [--timed 8]
//        [--warmup 2] [--cache <dir>] [--json <file>]
//
// `--compare` takes a second checkout (for example a `git worktree add` of the
// baseline commit). Seeds are built with the baseline's schema, and each side
// applies its own pending migrations before timing. `--cache` keeps seeded
// templates between invocations.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { startWorkerd } from "./write-floor/workerd.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const benchDir = path.join(here, "write-floor");

const options = { sizes: "10000,100000,600000", runs: "5", hosts: "node,workerd", compare: null, timed: "8", warmup: "2", cache: null, json: null };
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index].replace(/^--/, "");
  const value = process.argv[index + 1];
  if (!(key in options) || value === undefined) {
    console.error(`Unknown or incomplete option --${key}`);
    process.exit(2);
  }
  options[key] = ["compare", "cache", "json"].includes(key) ? path.resolve(value) : value;
}
const sizes = options.sizes.split(",").map(Number);
const hosts = options.hosts.split(",");
const runs = Number(options.runs);
const outDir = mkdtempSync(path.join(tmpdir(), "write-floor-"));
const cacheDir = options.cache ?? path.join(outDir, "cache");

function retarget(checkout) {
  const srcPrefix = path.join(repoRoot, "src") + path.sep;
  return {
    name: "retarget-src",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^\.\.?\// }, (args) => {
        const resolved = path.resolve(args.resolveDir, args.path);
        if (checkout === repoRoot || !resolved.startsWith(srcPrefix)) {
          return undefined;
        }
        const retargeted = path.join(checkout, "src", resolved.slice(srcPrefix.length));
        return pluginBuild.resolve(`./${path.basename(retargeted)}`, { kind: args.kind, resolveDir: path.dirname(retargeted) });
      });
    },
  };
}

async function bundle({ checkout, entry, stdin, outfile, platform }) {
  await build({
    ...(stdin === undefined ? { entryPoints: [entry] } : { stdin: { contents: stdin, resolveDir: benchDir, loader: "ts" } }),
    bundle: true,
    platform,
    format: "esm",
    target: "es2022",
    outfile,
    logLevel: "error",
    external: ["cloudflare:workers", "node:*"],
    conditions: platform === "neutral" ? ["workerd", "worker", "browser"] : [],
    mainFields: platform === "neutral" ? ["module", "main"] : undefined,
    plugins: [retarget(checkout)],
  });
  return outfile;
}

function workerdConfig(name, bundleFile) {
  const configPath = path.join(outDir, `${name}.jsonc`);
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "writefloor",
      main: `./${path.basename(bundleFile)}`,
      compatibility_date: "2026-12-01",
      no_bundle: true,
      exports: { WriteFloorBench: { type: "durable-object", storage: "sqlite" } },
    }),
  );
  return configPath;
}

const gitHead = (checkout) => spawnSync("git", ["-C", checkout, "describe", "--always", "--dirty"], { encoding: "utf8" }).stdout.trim();
const sides = [];
if (options.compare !== null) {
  sides.push({ name: "baseline", checkout: options.compare });
}
sides.push({ name: "current", checkout: repoRoot });
for (const side of sides) {
  side.head = gitHead(side.checkout);
  side.nodeBundle = await bundle({ checkout: side.checkout, entry: path.join(benchDir, "node-entry.ts"), outfile: path.join(outDir, `${side.name}-node.mjs`), platform: "node" });
  side.workerdBundle = await bundle({ checkout: side.checkout, entry: path.join(benchDir, "workerd-entry.ts"), outfile: path.join(outDir, `${side.name}-workerd.js`), platform: "neutral" });
  side.config = workerdConfig(side.name, side.workerdBundle);
}
const seedSide = sides[0];
const seedBundle = await bundle({
  checkout: seedSide.checkout,
  stdin: `import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../../../src/worker/migrations";
import { seedDatabase } from "./seed";
const [file, size] = process.argv.slice(2);
const db = new DatabaseSync(file);
const manifest = seedDatabase(db, Number(size), MIGRATIONS);
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
db.close();
process.stdout.write(JSON.stringify({ size: manifest.size, schemaVersion: manifest.schemaVersion }));`,
  outfile: path.join(outDir, "seed.mjs"),
  platform: "node",
});

function findSqlite(dataDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".sqlite") && entry.name !== "metadata.sqlite") {
        found.push(full);
      }
    }
  };
  walk(dataDir);
  if (found.length !== 1) {
    throw new Error(`expected one Durable Object SQLite file under ${dataDir}, found ${found.length}`);
  }
  return found[0];
}

async function templateFor(size) {
  const dir = path.join(cacheDir, `size-${size}-${seedSide.head}`);
  if (existsSync(path.join(dir, "done"))) {
    return dir;
  }
  rmSync(dir, { recursive: true, force: true });
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const server = await startWorkerd({ configPath: seedSide.config, dataDir, probePath: "/touch" });
  await server.stop();
  const file = findSqlite(dataDir);
  const started = performance.now();
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", seedBundle, file, String(size)], { encoding: "utf8" });
  if (child.status !== 0) {
    throw new Error(`seed failed:\n${child.stderr}`);
  }
  for (const suffix of ["-wal", "-shm"]) {
    rmSync(`${file}${suffix}`, { force: true });
  }
  writeFileSync(path.join(dir, "done"), child.stdout);
  process.stderr.write(`seeded ${size} Messages in ${((performance.now() - started) / 1000).toFixed(1)} s\n`);
  return dir;
}

function runNode(side, template) {
  const file = path.join(outDir, `run-${side.name}.sqlite`);
  copyFileSync(findSqlite(path.join(template, "data")), file);
  const child = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", side.nodeBundle, "--db", file, "--timed", options.timed, "--warmup", options.warmup],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${file}${suffix}`, { force: true });
  }
  if (child.status !== 0) {
    throw new Error(`node run failed (${side.name}):\n${child.stderr}`);
  }
  return JSON.parse(child.stdout.trim().split("\n").at(-1));
}

const OPERATIONS = ["send", "reply", "reaction.add", "reaction.remove", "edit", "edit.unmention", "delete.reply", "delete.root", "read.conversation", "read.thread"];

async function post(server, pathname, body) {
  const response = await fetch(`${server.baseUrl}${pathname}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${pathname} -> HTTP ${response.status}: ${text}\n${server.stderrTail()}`);
  }
  return JSON.parse(text);
}

async function runWorkerd(side, template) {
  const dataDir = path.join(outDir, `run-${side.name}-data`);
  rmSync(dataDir, { recursive: true, force: true });
  cpSync(path.join(template, "data"), dataDir, { recursive: true });
  const server = await startWorkerd({ configPath: side.config, dataDir });
  try {
    const setup = await post(server, "/setup");
    const samples = { noop: [] };
    const warmup = Number(options.warmup);
    for (let index = 0; index < warmup + Number(options.timed); index += 1) {
      for (const operation of [...OPERATIONS, "noop"]) {
        const started = performance.now();
        const result = await post(server, operation === "noop" ? "/noop" : `/op?name=${operation}&i=${index}`);
        const ms = performance.now() - started;
        if (index >= warmup) {
          (samples[operation] ??= []).push({ ms, statements: result.statements ?? 0, rowsRead: result.rowsRead ?? 0, frames: result.frames ?? 0, digest: result.digest ?? "" });
        }
      }
    }
    const profile = await post(server, "/profile");
    const plans = {};
    for (const entry of profile) {
      if (!(entry.query in plans) && /^(SELECT|WITH)/i.test(entry.query)) {
        plans[entry.query] = await post(server, "/plan", { query: entry.query, bindings: Array((entry.query.match(/\?/g) ?? []).length).fill(null) });
      }
    }
    return { size: setup.size, migrationsApplied: setup.migrationsApplied, samples, profile, plans };
  } finally {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
};

const results = [];
for (const size of sizes) {
  const template = await templateFor(size);
  for (let run = 0; run < runs; run += 1) {
    for (const host of hosts) {
      for (const side of sides) {
        const load = loadavg()[0];
        const result = host === "node" ? runNode(side, template) : await runWorkerd(side, template);
        const digest = OPERATIONS.map((operation) => result.samples[operation].map((sample) => sample.digest).join(",")).join(";");
        results.push({ size, run, host, side: side.name, load, digest, ...result });
        process.stderr.write(
          `size ${size} run ${run + 1}/${runs} ${host} ${side.name} (load ${load.toFixed(2)}): reaction.add ${median(result.samples["reaction.add"].map((sample) => sample.ms)).toFixed(2)} ms\n`,
        );
      }
    }
  }
}

const rows = [["host", "size", "operation", ...sides.flatMap((side) => [`${side.name} ms median [range]`, "stmts", "rows read"])]];
const report = { runs, sizes, sides: sides.map(({ name, head, checkout }) => ({ name, head, checkout })), cells: [], load: {}, digests: {} };
let mismatches = 0;
for (const host of hosts) {
  for (const size of sizes) {
    const cellResults = results.filter((result) => result.host === host && result.size === size);
    const digests = new Set(cellResults.map((result) => result.digest));
    report.digests[`${host} ${size}`] = digests.size;
    if (digests.size !== 1) {
      mismatches += 1;
    }
    for (const operation of [...OPERATIONS, ...(host === "workerd" ? ["noop"] : [])]) {
      const row = [host, String(size), operation];
      for (const side of sides) {
        const sideResults = cellResults.filter((result) => result.side === side.name);
        const perRun = sideResults.map((result) => median(result.samples[operation].map((sample) => sample.ms)));
        const statements = median(sideResults[0].samples[operation].map((sample) => sample.statements));
        const rowsRead = host === "workerd" ? median(sideResults[0].samples[operation].map((sample) => sample.rowsRead)) : null;
        const loads = sideResults.map((result) => result.load);
        report.cells.push({ host, size, operation, side: side.name, perRunMedianMs: perRun, medianMs: median(perRun), minMs: Math.min(...perRun), maxMs: Math.max(...perRun), statements, rowsRead, loads });
        row.push(`${median(perRun).toFixed(3)} [${Math.min(...perRun).toFixed(3)}-${Math.max(...perRun).toFixed(3)}]`, String(statements), rowsRead === null ? "-" : String(rowsRead));
      }
      rows.push(row);
    }
  }
}
const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
console.log(rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ")).join("\n"));
const loads = results.map((result) => result.load);
console.log(`\nruns per side: ${runs}; timed ops per run: ${options.timed}; load average (1 min) at run start: ${Math.min(...loads).toFixed(2)}-${Math.max(...loads).toFixed(2)}`);
console.log(`sides: ${sides.map((side) => `${side.name}@${side.head}`).join(", ")}`);

// Statements whose rows read per call grow with Conversation size (workerd).
if (hosts.includes("workerd")) {
  const smallest = Math.min(...sizes);
  const largest = Math.max(...sizes);
  for (const side of sides) {
    const perCall = (size) => {
      const result = results.find((candidate) => candidate.host === "workerd" && candidate.size === size && candidate.side === side.name);
      return new Map(result.profile.map((entry) => [`${entry.operation} | ${entry.query}`, { ...entry, perCall: entry.rowsRead / entry.calls }]));
    };
    const small = perCall(smallest);
    const large = perCall(largest);
    const plans = results.find((candidate) => candidate.host === "workerd" && candidate.size === largest && candidate.side === side.name).plans;
    const growing = [...large.entries()]
      .filter(([key, entry]) => entry.perCall >= 100 && entry.perCall > 2 * (small.get(key)?.perCall ?? 0))
      .sort((left, right) => right[1].perCall - left[1].perCall);
    console.log(`\nstatements whose rows read per call grow with size (${side.name}, ${smallest} -> ${largest}):`);
    for (const [key, entry] of growing) {
      console.log(`  ${(small.get(key)?.perCall ?? 0).toFixed(0)} -> ${entry.perCall.toFixed(0)} rows/call  ${key.slice(0, 220)}`);
      if (plans[entry.query]) {
        console.log(`      plan: ${plans[entry.query].join(" | ")}`);
      }
    }
    if (growing.length === 0) {
      console.log("  none");
    }
    report[`growing_${side.name}`] = growing.map(([key, entry]) => ({ key, smallPerCall: small.get(key)?.perCall ?? 0, largePerCall: entry.perCall, plan: plans[entry.query] ?? null }));
  }
}

if (options.json !== null) {
  writeFileSync(options.json, `${JSON.stringify({ ...report, results: results.map(({ profile, plans, ...rest }) => ({ ...rest, profile, plans })) }, null, 2)}\n`);
}
console.log(`\nresult digests per (host, size): ${JSON.stringify(report.digests)}; node and workerd agree: ${hosts.length < 2 ? "n/a" : sizes.every((size) => new Set(hosts.map((host) => results.find((result) => result.host === host && result.size === size).digest)).size === 1)}`);
if (mismatches > 0) {
  console.error(`FAIL: ${mismatches} (host, size) cells produced different results across runs or sides`);
  process.exit(1);
}
console.log("OK: every run of each size produced identical results and frames");
if (options.cache === null) {
  rmSync(outDir, { recursive: true, force: true });
}
