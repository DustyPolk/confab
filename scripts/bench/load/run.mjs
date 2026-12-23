#!/usr/bin/env node
// Confab capacity load test against the real server inside workerd.
//
// Each measured step is an independent deployment: a fresh data directory is
// seeded with N Members and a message history (see seed.mjs), the built app is
// booted under the pinned workerd binary (see server.mjs), N simulated Members
// each open one WebSocket from load-generator processes (generator.mjs), and a
// mixed open-loop workload runs for a warmup and then a measured hold. One JSON
// line per step goes to the results file; summarize.mjs turns them into tables.
//
// Usage:
//   pnpm bench:load [--scenario mixed|burst|connect|idle|search|profile|profile-connect]
//                   [--steps 100,250,500,1000,2000,5000] [--runs 1]
//                   [--hold 60] [--warmup 15] [--messages 100000] [--seed 1]
//                   [--rate 1] [--generators auto] [--out <file.jsonl>]
//                   [--burst-members 1000] [--burst-rates 1,2,5,10,20,50,100]
//                   [--deflate 0|1] [--keep 1]
//                   [--worker-config <wrangler.jsonc>]  (experiments: run a
//                   different Worker build; the seed always uses this repo's)
// Scenarios:
//   mixed   the headline ramp: every step at the stated per-Member activity
//   search  the mixed workload plus search requests ("before the search fix")
//   burst   everyone in #general is connected and idle; one Member posts to
//           #general at increasing rates until delivery lags
//   connect every Member of a step connects at once, as after a server restart,
//           until every one of them sees everyone online
//   idle    RSS per idle socket, plus whether WebSocket hibernation evicts the
//           Durable Object in self-hosted workerd
//   profile one mixed step with a V8 CPU profile of the workerd isolate
//           (not a reported number: the profiler slows the server down)
//   profile-connect
//           the same profile while every socket of one step connects at once
import { fork, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { Histogram, mergeHistogramMaps } from "./histogram.mjs";
import { seedWorkspace } from "./seed.mjs";
import { REPO_ROOT, readProcStats, readThreadStats, reservePort, startServer } from "./server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------
const defaults = {
  scenario: "mixed",
  steps: "100,250,500,1000,2000,5000",
  runs: "1",
  hold: "60",
  warmup: "15",
  messages: "100000",
  seed: "1",
  rate: "1",
  generators: "auto",
  out: "",
  "burst-members": "1000",
  "burst-rates": "1,2,5,10,20,50,100",
  "burst-hold": "15",
  "idle-steps": "0,500,1000,2000,5000",
  keep: "0",
  label: "",
  deflate: "1",
  "worker-config": "",
};
const options = { ...defaults };
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index].replace(/^--/, "");
  if (!(key in defaults) || process.argv[index + 1] === undefined) {
    console.error(`Unknown or incomplete option --${key}. Options: ${Object.keys(defaults).join(", ")}`);
    process.exit(2);
  }
  options[key] = process.argv[index + 1];
}
const seed = Number(options.seed);
const resultsDir = path.join(here, "results");
mkdirSync(resultsDir, { recursive: true });
const outFile = options.out || path.join(resultsDir, `${options.scenario}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);

/**
 * Workload assumption, per connected Member per minute. A Member who has the
 * app open sends one message every 5 minutes and reads far more than writes:
 * 1 read-marker update a minute, a history page every 2 minutes, a sidebar
 * refresh and a reaction every 5 minutes, a thread open every 10 minutes.
 * 2% of Members per minute close and reopen the app (presence churn), which
 * reloads /api/auth/me, /api/members and /api/conversations, reconnects the
 * WebSocket and loads one history page. Of the sends, 15% go to a DM, 20% are
 * thread replies, and the rest are channel roots, 10% of which go to #general
 * (everyone) and 90% to one of the Member's other channels (5 to 50 Members).
 * There is no typing indicator in the product, so none is simulated.
 */
function workloadFor(scale, extra = {}) {
  const rates = { send: 0.2, react: 0.2, read: 1, history: 0.5, thread: 0.1, sidebar: 0.2, churn: 0.02, search: 0, ...extra };
  return {
    rates: Object.fromEntries(Object.entries(rates).map(([name, value]) => [name, value * scale])),
    dmShare: 0.15,
    replyShare: 0.2,
    generalShare: 0.1,
  };
}

// Production-like env: what env/production.env.example sets, minus HTTPS
// (no Caddy in front). TRUST_PROXY_CLIENT_IP lets each simulated Member carry
// its own client IP in X-Confab-Client-Ip, as Caddy sets it in production.
const baseEnv = { ENVIRONMENT: "production", TRUST_PROXY_CLIENT_IP: "true" };

// ---------------------------------------------------------------------------
// Machine details
// ---------------------------------------------------------------------------
function machineInfo() {
  const workerdVersion = JSON.parse(readFileSync(path.join(REPO_ROOT, "node_modules/workerd/package.json"), "utf8")).version;
  const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).stdout.trim();
  return {
    cpu: os.cpus()[0]?.model,
    logicalCores: os.cpus().length,
    ramGiB: Math.round(os.totalmem() / 2 ** 30),
    kernel: os.release(),
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    workerd: workerdVersion,
    commit,
  };
}

/** Always rebuilds, so a run never measures a stale dist/ against newer sources. */
function build() {
  const result = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0) {
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Generator fleet
// ---------------------------------------------------------------------------
function generatorCount(members) {
  if (options.generators !== "auto") {
    return Number(options.generators);
  }
  return Math.min(8, Math.max(1, Math.ceil(members / 750)));
}

class Fleet {
  constructor(count) {
    this.children = Array.from({ length: count }, () => fork(path.join(here, "generator.mjs"), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] }));
    this.waiters = this.children.map(() => new Map());
    this.children.forEach((child, index) => {
      child.on("message", (message) => {
        const waiter = this.waiters[index].get(message.cmd);
        if (waiter !== undefined) {
          this.waiters[index].delete(message.cmd);
          waiter(message);
        }
      });
    });
  }

  ask(index, message, reply) {
    return new Promise((resolve) => {
      this.waiters[index].set(reply, resolve);
      this.children[index].send(message);
    });
  }

  all(messageFor, reply) {
    return Promise.all(this.children.map((_, index) => this.ask(index, messageFor(index), reply)));
  }

  pids() {
    return this.children.map((child) => child.pid);
  }

  kill() {
    for (const child of this.children) {
      child.kill("SIGKILL");
    }
  }
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------
function startSampler(serverPid, generatorPids) {
  const samples = [];
  let previous = { at: performance.now(), server: readProcStats(serverPid), threads: readThreadStats(serverPid), gens: generatorPids.map(readProcStats) };
  const timer = setInterval(() => {
    const at = performance.now();
    const server = readProcStats(serverPid);
    const threads = readThreadStats(serverPid);
    const gens = generatorPids.map(readProcStats);
    const seconds = (at - previous.at) / 1000;
    if (server !== null && previous.server !== null) {
      let topThread = 0;
      for (const [tid, thread] of Object.entries(threads)) {
        const before = previous.threads[tid]?.cpuSeconds ?? thread.cpuSeconds;
        topThread = Math.max(topThread, (thread.cpuSeconds - before) / seconds);
      }
      samples.push({
        serverCpuPct: (100 * (server.cpuSeconds - previous.server.cpuSeconds)) / seconds,
        topThreadPct: 100 * topThread,
        rssMiB: server.rssBytes / 2 ** 20,
        fds: server.fds,
        threads: server.threads,
        genCpuPct: gens.map((gen, index) =>
          gen === null || previous.gens[index] === null ? null : (100 * (gen.cpuSeconds - previous.gens[index].cpuSeconds)) / seconds,
        ),
        genRssMiB: gens.map((gen) => (gen === null ? null : gen.rssBytes / 2 ** 20)),
        load1: os.loadavg()[0],
      });
    }
    previous = { at, server, threads, gens };
  }, 1_000);
  return {
    stop() {
      clearInterval(timer);
      return samples;
    },
  };
}

function summarizeSamples(samples) {
  const stat = (values) => {
    const clean = values.filter((value) => value !== null && Number.isFinite(value)).sort((a, b) => a - b);
    if (clean.length === 0) {
      return null;
    }
    const round = (value) => Math.round(value * 10) / 10;
    return {
      mean: round(clean.reduce((sum, value) => sum + value, 0) / clean.length),
      p50: round(clean[Math.floor(clean.length / 2)]),
      max: round(clean[clean.length - 1]),
    };
  };
  const genCount = samples[0]?.genCpuPct.length ?? 0;
  return {
    seconds: samples.length,
    serverCpuPct: stat(samples.map((sample) => sample.serverCpuPct)),
    topThreadPct: stat(samples.map((sample) => sample.topThreadPct)),
    rssMiB: { start: Math.round(samples[0]?.rssMiB ?? 0), end: Math.round(samples.at(-1)?.rssMiB ?? 0), max: Math.round(Math.max(...samples.map((sample) => sample.rssMiB))) },
    fds: { max: Math.max(...samples.map((sample) => sample.fds ?? 0)) },
    threads: samples.at(-1)?.threads ?? null,
    generators: Array.from({ length: genCount }, (_, index) => ({
      cpuPct: stat(samples.map((sample) => sample.genCpuPct[index])),
      rssMiBMax: Math.round(Math.max(...samples.map((sample) => sample.genRssMiB[index] ?? 0))),
    })),
    load1: stat(samples.map((sample) => sample.load1)),
  };
}

// ---------------------------------------------------------------------------
// Report merging
// ---------------------------------------------------------------------------
function mergeReports(reports, manifest, stableSet, seconds) {
  const routes = {};
  const status = {};
  const delivery = {};
  const frames = {};
  let frameBytes = 0;
  const sent = [];
  const received = {};
  const closes = {};
  let wsErrors = 0;
  let backlogSkips = 0;
  const errorSamples = {};
  for (const report of reports) {
    for (const [key, samples] of Object.entries(report.errorSamples)) {
      errorSamples[key] = [...(errorSamples[key] ?? []), ...samples].slice(0, 3);
    }
    for (const [name, route] of Object.entries(report.routes)) {
      mergeHistogramMaps(routes, { [name]: route.hist });
      status[name] ??= {};
      for (const [code, count] of Object.entries(route.status)) {
        status[name][code] = (status[name][code] ?? 0) + count;
      }
    }
    mergeHistogramMaps(delivery, report.delivery);
    for (const [type, count] of Object.entries(report.frames)) {
      frames[type] = (frames[type] ?? 0) + count;
    }
    frameBytes += report.frameBytes;
    sent.push(...report.sent);
    for (const [marker, count] of Object.entries(report.received)) {
      received[marker] = (received[marker] ?? 0) + count;
    }
    for (const [code, count] of Object.entries(report.closes)) {
      closes[code] = (closes[code] ?? 0) + count;
    }
    wsErrors += report.wsErrors;
    backlogSkips += report.backlogSkips;
  }
  // Every stable Member of the Conversation holds exactly one socket for the
  // whole hold, so each accepted send must reach exactly that many of them.
  let expected = 0;
  let got = 0;
  let missingMessages = 0;
  for (const [marker, conversationIndex] of sent) {
    const want = manifest.conversations[conversationIndex].members.filter((member) => stableSet.has(member)).length;
    const have = received[marker] ?? 0;
    expected += want;
    got += Math.min(have, want);
    if (have < want) {
      missingMessages += 1;
    }
  }
  let errors = 0;
  let rateLimited = 0;
  let requests = 0;
  for (const codes of Object.values(status)) {
    for (const [code, count] of Object.entries(codes)) {
      requests += count;
      if (code === "429") {
        rateLimited += count;
      } else if (!/^(2\d\d|101)$/.test(code)) {
        errors += count;
      }
    }
  }
  return {
    histograms: { routes, delivery },
    routes: Object.fromEntries(Object.entries(routes).map(([name, hist]) => [name, { ...hist.summary(), status: status[name] }])),
    delivery: Object.fromEntries(Object.entries(delivery).map(([kind, hist]) => [kind, hist.summary()])),
    lateDeliveries: delivery.all?.countAbove(1_000) ?? 0,
    sendsAccepted: sent.length,
    sendsPerSecond: Math.round((sent.length / seconds) * 100) / 100,
    framesPerSecond: Math.round(Object.values(frames).reduce((sum, count) => sum + count, 0) / seconds),
    frameMiBPerSecond: Math.round((frameBytes / 2 ** 20 / seconds) * 100) / 100,
    frames,
    requests,
    requestsPerSecond: Math.round((requests / seconds) * 10) / 10,
    errors,
    rateLimited,
    expectedDeliveries: expected,
    droppedDeliveries: expected - got,
    messagesWithMissingDeliveries: missingMessages,
    unexpectedCloses: closes,
    wsErrors,
    backlogSkips,
    errorSamples,
    generators: reports.map((report) => ({
      cpuPct: Math.round((100 * report.cpuMs) / report.wallMs),
      eventLoopP99Ms: Math.round(report.eventLoopP99Ms * 10) / 10,
      eventLoopMaxMs: Math.round(report.eventLoopMaxMs * 10) / 10,
      openSockets: report.openSockets,
      inFlightAtEnd: report.inFlight,
    })),
  };
}

function compact(record) {
  // Keep raw histograms so the summariser can merge runs exactly.
  const { histograms, ...rest } = record.measured;
  return {
    ...record,
    measured: rest,
    histograms: {
      routes: Object.fromEntries(Object.entries(histograms.routes).map(([name, hist]) => [name, hist.toJSON()])),
      delivery: Object.fromEntries(Object.entries(histograms.delivery).map(([name, hist]) => [name, hist.toJSON()])),
    },
  };
}

function writeRecord(record) {
  appendFileSync(outFile, `${JSON.stringify(record)}\n`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// One deployment
// ---------------------------------------------------------------------------
async function withDeployment({ members, env = {}, inspector = false }, body) {
  const workDir = mkdtempSync(path.join(os.tmpdir(), "confab-load-"));
  const removeWorkDir = () => rmSync(workDir, { recursive: true, force: true });
  if (options.keep !== "1") {
    process.once("exit", removeWorkDir);
  }
  const dataDir = path.join(workDir, "data");
  const fullEnv = { ...baseEnv, ...env };
  const seedStarted = performance.now();
  const manifest = await seedWorkspace({ dataDir, workDir, env: fullEnv, members, messages: Number(options.messages), seed });
  const manifestPath = path.join(workDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const seedMs = Math.round(performance.now() - seedStarted);
  const inspectorPort = inspector ? await reservePort() : undefined;
  const server = await startServer({
    dataDir,
    workDir,
    env: fullEnv,
    logFile: path.join(workDir, "server.log"),
    inspectorPort,
    configPath: options["worker-config"] ? path.resolve(options["worker-config"]) : undefined,
  });
  const count = generatorCount(members);
  const fleet = new Fleet(count);
  try {
    // Every 10th Member churns (closes and reopens the app); the other 90%
    // keep one socket open for the whole step and are the delivery audience.
    const all = Array.from({ length: members }, (_, index) => index);
    const stable = all.filter((index) => index % 10 !== 9);
    const stableSet = new Set(stable);
    const slices = Array.from({ length: count }, (_, gen) => all.filter((index) => index % count === gen));
    await fleet.all(
      (gen) => ({
        cmd: "init",
        genId: gen,
        seed,
        baseUrl: server.baseUrl,
        manifestPath,
        userIndexes: slices[gen],
        stableIndexes: slices[gen].filter((index) => stableSet.has(index)),
        deflate: options.deflate === "1",
        trackPresence: options.scenario === "connect",
      }),
      "ready",
    );
    return await body({ server, fleet, manifest, stableSet, slices, seedMs, inspectorPort });
  } finally {
    fleet.kill();
    await server.stop();
    if (options.keep !== "1") {
      process.off("exit", removeWorkDir);
      removeWorkDir();
    } else {
      console.error(`kept ${workDir}`);
    }
  }
}

async function connectFleet(fleet, members) {
  const started = performance.now();
  const results = await fleet.all(() => ({ cmd: "connect", concurrency: Math.max(4, Math.ceil(100 / fleet.children.length)) }), "connected");
  const connectReports = (await fleet.all(() => ({ cmd: "report" }), "report")).map((message) => message.report);
  const connectHist = new Histogram();
  const status = {};
  const frames = {};
  let frameBytes = 0;
  for (const report of connectReports) {
    frameBytes += report.frameBytes ?? 0;
    for (const [type, count] of Object.entries(report.frames ?? {})) {
      frames[type] = (frames[type] ?? 0) + count;
    }
    connectHist.merge(new Histogram(report.routes.ws_connect?.hist ?? {}));
    for (const [code, count] of Object.entries(report.routes.ws_connect?.status ?? {})) {
      status[code] = (status[code] ?? 0) + count;
    }
  }
  return {
    members,
    ms: Math.round(performance.now() - started),
    failures: results.reduce((sum, result) => sum + result.failures, 0),
    latency: connectHist.summary(),
    status,
    frames,
    frameBytes,
  };
}

async function mixedStep(members, run, scenario, workload) {
  return withDeployment({ members }, async ({ server, fleet, manifest, stableSet, seedMs }) => {
    const loadStart = os.loadavg();
    const connect = await connectFleet(fleet, members);
    console.error(`  connected ${members} sockets in ${connect.ms} ms (failures ${connect.failures})`);
    await fleet.all(() => ({ cmd: "run", workload }), "running");
    await sleep(Number(options.warmup) * 1000);
    const warmup = mergeReports((await fleet.all(() => ({ cmd: "report" }), "report")).map((message) => message.report), manifest, stableSet, Number(options.warmup));
    const sampler = startSampler(server.pid, fleet.pids());
    const holdStarted = performance.now();
    await sleep(Number(options.hold) * 1000);
    await fleet.all(() => ({ cmd: "stop" }), "stopped");
    const holdSeconds = (performance.now() - holdStarted) / 1000;
    await sleep(5_000); // drain: let in-flight sends finish and frames arrive
    const samples = sampler.stop();
    const reports = (await fleet.all(() => ({ cmd: "report" }), "report")).map((message) => message.report);
    const measured = mergeReports(reports, manifest, stableSet, holdSeconds);
    return compact({
      scenario,
      label: options.label || (scenario === "search" ? "before the search fix" : ""),
      deflate: options.deflate === "1",
      workerConfig: options["worker-config"] || null,
      run,
      members,
      at: new Date().toISOString(),
      machine: machineInfo(),
      loadavgBefore: loadStart,
      loadavgAfter: os.loadavg(),
      workload,
      seed,
      seedCounts: manifest.counts,
      seedMs,
      generatorProcesses: fleet.children.length,
      connect,
      warmup: { errors: warmup.errors, rateLimited: warmup.rateLimited, droppedDeliveries: warmup.droppedDeliveries },
      holdSeconds: Math.round(holdSeconds * 10) / 10,
      measured,
      resources: summarizeSamples(samples),
    });
  });
}

function printStep(record) {
  const m = record.measured;
  const r = record.resources;
  console.error(
    `  ${record.members} members: sends ${m.sendsPerSecond}/s, frames ${m.framesPerSecond}/s, req ${m.requestsPerSecond}/s, ` +
      `delivery p50/p95/p99 ${m.delivery.all?.p50}/${m.delivery.all?.p95}/${m.delivery.all?.p99} ms, ` +
      `send p95 ${m.routes.send_channel?.p95} ms, errors ${m.errors}, 429 ${m.rateLimited}, dropped ${m.droppedDeliveries}/${m.expectedDeliveries}, ` +
      `server cpu ${r.serverCpuPct?.mean}% (top thread ${r.topThreadPct?.mean}% max ${r.topThreadPct?.max}%), rss ${r.rssMiB.end} MiB, ` +
      `gen cpu max ${Math.max(...m.generators.map((gen) => gen.cpuPct))}%, gen loop p99 max ${Math.max(...m.generators.map((gen) => gen.eventLoopP99Ms))} ms`,
  );
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
async function runMixed(scenario, extraRates) {
  const steps = options.steps.split(",").map(Number);
  // Runs go round-robin over the steps (all steps once, then again) so drift
  // and background noise land on every step alike.
  for (let run = 1; run <= Number(options.runs); run += 1) {
    for (const members of steps) {
      console.error(`[${scenario}] ${members} members, run ${run}`);
      const record = await mixedStep(members, run, scenario, workloadFor(Number(options.rate), extraRates));
      writeRecord(record);
      printStep(record);
    }
  }
}

async function runBurst() {
  const members = Number(options["burst-members"]);
  const rates = options["burst-rates"].split(",").map(Number);
  for (let run = 1; run <= Number(options.runs); run += 1) {
    // The burst sender is one Member posting far above the default
    // MESSAGE_SEND_RATE_LIMIT_MAX (120 a minute), so that limit is raised.
    await withDeployment({ members, env: { MESSAGE_SEND_RATE_LIMIT_MAX: "1000000" } }, async ({ server, fleet, manifest, stableSet, slices }) => {
      const connect = await connectFleet(fleet, members);
      console.error(`[burst] ${members} members connected in ${connect.ms} ms, run ${run}`);
      const senderGen = 1 % fleet.children.length;
      const senderLocal = slices[senderGen].indexOf(stableSetFirst(slices[senderGen], stableSet));
      for (const rate of rates) {
        await fleet.all(() => ({ cmd: "reset" }), "reset-done");
        const sampler = startSampler(server.pid, fleet.pids());
        await fleet.ask(senderGen, { cmd: "burst", rate, localUserIndex: senderLocal }, "running");
        const started = performance.now();
        await sleep(Number(options["burst-hold"]) * 1000);
        await fleet.ask(senderGen, { cmd: "stop" }, "stopped");
        const seconds = (performance.now() - started) / 1000;
        await sleep(5_000);
        const samples = sampler.stop();
        const reports = (await fleet.all(() => ({ cmd: "report" }), "report")).map((message) => message.report);
        const measured = mergeReports(reports, manifest, stableSet, seconds);
        const record = compact({
          scenario: "burst",
          label: options.label,
          run,
          members,
          offeredRate: rate,
          at: new Date().toISOString(),
          machine: machineInfo(),
          seed,
          seedCounts: manifest.counts,
          connect,
          holdSeconds: Math.round(seconds * 10) / 10,
          measured,
          resources: summarizeSamples(samples),
        });
        writeRecord(record);
        const m = record.measured;
        console.error(
          `  rate ${rate}/s: accepted ${m.sendsPerSecond}/s, frames ${m.framesPerSecond}/s, delivery p50/p95/p99 ${m.delivery.all?.p50}/${m.delivery.all?.p95}/${m.delivery.all?.p99} ms, ` +
            `send p95 ${m.routes.send_general?.p95} ms, errors ${m.errors}, dropped ${m.droppedDeliveries}/${m.expectedDeliveries}, ` +
            `top thread ${record.resources.topThreadPct?.mean}%, gen cpu max ${Math.max(...m.generators.map((gen) => gen.cpuPct))}%`,
        );
        if ((m.delivery.all?.p95 ?? 0) > 5_000) {
          console.error("  p95 delivery above 5 s; stopping the burst ramp");
          break;
        }
      }
    });
  }
}

function stableSetFirst(slice, stableSet) {
  return slice.find((index) => index !== 0 && stableSet.has(index));
}

async function runIdle() {
  const steps = options["idle-steps"].split(",").map(Number);
  const members = Math.max(...steps);
  await withDeployment({ members }, async ({ server, fleet, slices }) => {
    const samples = [];
    const measure = async (label, connected) => {
      await sleep(10_000);
      const stats = readProcStats(server.pid);
      samples.push({ label, connected, rssMiB: Math.round((stats.rssBytes / 2 ** 20) * 10) / 10, fds: stats.fds });
      console.error(`[idle] ${label}: ${connected} sockets, rss ${samples.at(-1).rssMiB} MiB, fds ${stats.fds}`);
    };
    await measure("booted", 0);
    // Connect in increments by asking each generator to open sockets for a
    // growing prefix of its slice.
    let connected = 0;
    for (const target of steps.filter((step) => step > 0)) {
      const perGen = slices.map((slice) => slice.filter((index) => index < target).length);
      const results = await fleet.all((gen) => ({ cmd: "connect-prefix", count: perGen[gen] }), "connected");
      connected = perGen.reduce((sum, value) => sum + value, 0) - results.reduce((sum, result) => sum + result.failures, 0);
      await measure("connected", connected);
    }
    await sleep(50_000);
    await measure("idle 60 s", connected);
    const perSocket = [];
    for (let index = 1; index < samples.length; index += 1) {
      const a = samples[index - 1];
      const b = samples[index];
      if (b.connected > a.connected) {
        perSocket.push(Math.round(((b.rssMiB - a.rssMiB) * 1024 * 10) / (b.connected - a.connected)) / 10);
      }
    }
    writeRecord({ scenario: "idle", at: new Date().toISOString(), machine: machineInfo(), members, samples, rssKiBPerSocketBySegment: perSocket });
  });
  await probeHibernation();
}

/**
 * Builds a probe Worker that subclasses Workspace only to log each constructor
 * run, then checks whether the Durable Object is evicted (and constructed
 * again) while sockets stay connected and idle. The probe build is used for
 * this check only; every capacity number uses the unmodified build.
 */
async function probeHibernation() {
  const { build } = await import("esbuild");
  const workDir = mkdtempSync(path.join(os.tmpdir(), "confab-hibernation-"));
  const entry = path.join(workDir, "probe-entry.ts");
  writeFileSync(
    entry,
    `import worker, { Workspace as Base } from ${JSON.stringify(path.join(REPO_ROOT, "src/worker/index.ts"))};
export class Workspace extends Base {
  constructor(ctx: DurableObjectState, env: never) {
    super(ctx, env);
    console.log(JSON.stringify({ event: "probe", msg: "workspace constructed", at: Date.now(), sockets: ctx.getWebSockets().length }));
  }
}
export default worker;
`,
  );
  const distWorker = path.join(workDir, "dist/worker/index.js");
  await build({ entryPoints: [entry], outfile: distWorker, bundle: true, format: "esm", platform: "neutral", target: "es2022", external: ["cloudflare:workers"], logLevel: "error" });
  const config = readFileSync(path.join(REPO_ROOT, "wrangler.jsonc"), "utf8")
    .replace('"./dist/worker/index.js"', JSON.stringify(distWorker))
    .replace('"./dist/web"', JSON.stringify(path.join(REPO_ROOT, "dist/web")));
  const configPath = path.join(workDir, "wrangler.probe.jsonc");
  writeFileSync(configPath, config);
  const constructed = [];
  const dataDir = path.join(workDir, "data");
  const members = 200;
  const manifest = await seedWorkspace({ dataDir, workDir, env: baseEnv, members, messages: 1000, seed });
  const server = await startServer({
    dataDir,
    workDir,
    env: baseEnv,
    configPath,
    logFile: path.join(workDir, "probe.log"),
    onStdoutLine: (line) => {
      if (line.includes('"workspace constructed"')) {
        constructed.push(JSON.parse(line));
      }
    },
  });
  const sockets = [];
  const frames = [];
  try {
    const { sessionTokenFor } = await import("./seed.mjs");
    for (let index = 1; index <= 20; index += 1) {
      const socket = new WebSocket(`${server.baseUrl.replace("http", "ws")}/ws`, {
        headers: { cookie: `__Host-confab_session=${sessionTokenFor(seed, index)}`, origin: server.baseUrl, "x-confab-client-ip": `10.9.0.${index}` },
      });
      socket.on("message", (data) => frames.push(String(data).slice(0, 40)));
      await new Promise((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      sockets.push(socket);
    }
    const afterConnect = constructed.length;
    const rssConnected = readProcStats(server.pid).rssBytes;
    console.error(`[hibernation] 20 sockets open, constructor runs so far: ${afterConnect}; idling 120 s`);
    await sleep(120_000);
    const afterIdle = constructed.length;
    const rssIdle = readProcStats(server.pid).rssBytes;
    const framesBefore = frames.length;
    const token = sessionTokenFor(seed, 1);
    const send = await fetch(`${server.baseUrl}/api/conversations/${manifest.conversations[0].id}/messages`, {
      method: "POST",
      headers: { cookie: `__Host-confab_session=${token}`, origin: server.baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ body: "after idle", clientMessageId: "probe-after-idle" }),
    });
    await sleep(1_000);
    const openSockets = sockets.filter((socket) => socket.readyState === WebSocket.OPEN).length;
    const record = {
      scenario: "hibernation",
      at: new Date().toISOString(),
      machine: machineInfo(),
      socketsOpened: sockets.length,
      constructorRunsAfterConnect: afterConnect,
      constructorRunsAfterIdle120s: afterIdle,
      constructorRunsAfterSend: constructed.length,
      constructed,
      rssMiBConnected: Math.round(rssConnected / 2 ** 20),
      rssMiBAfterIdle: Math.round(rssIdle / 2 ** 20),
      sendStatusAfterIdle: send.status,
      framesReceivedAfterIdleSend: frames.length - framesBefore,
      socketsStillOpen: openSockets,
    };
    writeRecord(record);
    console.error(`[hibernation] ${JSON.stringify({ ...record, constructed: undefined, machine: undefined })}`);
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }
    await server.stop();
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runProfile() {
  const members = Number(options.steps.split(",")[0]);
  const workload = workloadFor(Number(options.rate));
  await withDeployment({ members, inspector: true }, async ({ fleet, inspectorPort }) => {
    await connectFleet(fleet, members);
    await fleet.all(() => ({ cmd: "run", workload }), "running");
    await sleep(Number(options.warmup) * 1000);
    const profiler = await startCpuProfile(inspectorPort);
    await sleep(Number(options.hold) * 1000);
    const profile = await profiler.stop();
    await fleet.all(() => ({ cmd: "stop" }), "stopped");
    writeProfile(`profile-${members}`, profile);
  });
}

/** A reconnect storm: the time until every socket is open, and until every Member sees everyone online. */
async function runConnect() {
  for (let run = 1; run <= Number(options.runs); run += 1) {
    for (const members of options.steps.split(",").map(Number)) {
      await withDeployment({ members }, async ({ server, fleet }) => {
        const cpuBefore = readProcStats(server.pid).cpuSeconds;
        const started = performance.now();
        const connect = await connectFleet(fleet, members);
        let wrong = members;
        while (wrong > 0 && performance.now() - started < connect.ms + 30_000) {
          const replies = await fleet.all(() => ({ cmd: "presence-check", expected: members }), "presence-checked");
          wrong = replies.reduce((sum, reply) => sum + reply.wrong, 0);
          if (wrong > 0) {
            await sleep(20);
          }
        }
        const settledMs = Math.round(performance.now() - started);
        const reports = (await fleet.all(() => ({ cmd: "report" }), "report")).map((message) => message.report);
        const record = {
          scenario: "connect",
          label: options.label,
          at: new Date().toISOString(),
          machine: machineInfo(),
          load1: os.loadavg()[0],
          run,
          connect,
          settledMs,
          wrongPresence: wrong,
          serverCpuSeconds: Math.round((readProcStats(server.pid).cpuSeconds - cpuBefore) * 100) / 100,
          rssMiB: Math.round(readProcStats(server.pid).rssBytes / 2 ** 20),
          // connectFleet's own report took the frames that arrived while connecting.
          framesAfterConnect: reports.reduce((sum, report) => sum + Object.values(report.frames).reduce((a, b) => a + b, 0), 0),
        };
        writeRecord(record);
        console.error(`[connect] ${JSON.stringify({ ...record, machine: undefined })}`);
        if (connect.failures > 0 || wrong > 0) {
          process.exitCode = 1;
        }
      });
    }
  }
}

/** A V8 CPU profile of the isolate while every socket connects at once. */
async function runProfileConnect() {
  const members = Number(options.steps.split(",")[0]);
  await withDeployment({ members, inspector: true }, async ({ fleet, inspectorPort }) => {
    const profiler = await startCpuProfile(inspectorPort);
    const connect = await connectFleet(fleet, members);
    const profile = await profiler.stop();
    console.error(`[profile-connect] ${members} sockets connected in ${connect.ms} ms under the profiler`);
    writeProfile(`profile-connect-${members}`, profile);
  });
}

function writeProfile(prefix, profile) {
  const file = path.join(resultsDir, `${prefix}-${Date.now()}.cpuprofile`);
  writeFileSync(file, JSON.stringify(profile));
  console.error(`[profile] wrote ${file}`);
  printTopFunctions(profile);
}

async function startCpuProfile(port) {
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
  const target = targets[0];
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => socket.once("open", resolve));
  let id = 0;
  const pending = new Map();
  socket.on("message", (data) => {
    const message = JSON.parse(String(data));
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  const call = (method, params = {}) =>
    new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
  await call("Profiler.enable");
  await call("Profiler.setSamplingInterval", { interval: 200 });
  await call("Profiler.start");
  return {
    async stop() {
      const result = await call("Profiler.stop");
      socket.close();
      return result.result.profile;
    },
  };
}

function printTopFunctions(profile) {
  const self = new Map();
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const counts = new Map();
  for (const sample of profile.samples) {
    counts.set(sample, (counts.get(sample) ?? 0) + 1);
  }
  let total = 0;
  for (const [nodeId, count] of counts) {
    const node = byId.get(nodeId);
    const frame = node.callFrame;
    const key = `${frame.functionName || "(anonymous)"} ${frame.url.split("/").pop()}:${frame.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + count);
    total += count;
  }
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  for (const [key, count] of top) {
    console.error(`  ${((100 * count) / total).toFixed(1).padStart(5)}%  ${key}`);
  }
}

// ---------------------------------------------------------------------------
// Ctrl-C or kill: exit through process.on("exit") so workerd is killed too.
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
build();
console.error(`results -> ${outFile}`);
console.error(`machine: ${JSON.stringify(machineInfo())}, load ${os.loadavg().map((value) => value.toFixed(2)).join(" ")}`);
try {
  switch (options.scenario) {
    case "mixed":
      await runMixed("mixed", {});
      break;
    case "search":
      // One search every 5 minutes per connected Member on top of the mix.
      await runMixed("search", { search: 0.2 });
      break;
    case "burst":
      await runBurst();
      break;
    case "connect":
      await runConnect();
      break;
    case "idle":
      await runIdle();
      break;
    case "profile":
      await runProfile();
      break;
    case "profile-connect":
      await runProfileConnect();
      break;
    default:
      throw new Error(`Unknown scenario ${options.scenario}`);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
