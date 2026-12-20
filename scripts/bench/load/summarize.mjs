#!/usr/bin/env node
// Summarises load-test JSON lines into Markdown tables: medians and ranges
// across runs per step, the knee (first step whose median p95 delivery passes
// the threshold or that shows errors or dropped deliveries), the burst ramp,
// idle socket cost, and the hibernation probe.
//
// Usage: pnpm bench:load:summary [--threshold 250] [files.jsonl ...]
// With no files, reads every scripts/bench/load/results/*.jsonl.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Histogram } from "./histogram.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let threshold = 250;
const files = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--threshold") {
    threshold = Number(args[++index]);
  } else {
    files.push(path.resolve(args[index]));
  }
}
if (files.length === 0) {
  const dir = path.join(here, "results");
  files.push(...readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort().map((name) => path.join(dir, name)));
}
const records = files.flatMap((file) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line)),
);

const median = (values) => {
  const clean = values.filter((value) => value !== null && value !== undefined && Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) {
    return null;
  }
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
};
const fmt = (value, digits = 0) => (value === null || value === undefined ? "-" : Number(value).toFixed(digits));
/** "median (min-max)" when there is more than one run, else the value. */
const cell = (values, digits = 0) => {
  const clean = values.filter((value) => value !== null && value !== undefined && Number.isFinite(value));
  if (clean.length === 0) {
    return "-";
  }
  if (clean.length === 1) {
    return fmt(clean[0], digits);
  }
  return `${fmt(median(clean), digits)} (${fmt(Math.min(...clean), digits)}-${fmt(Math.max(...clean), digits)})`;
};

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(item);
  }
  return groups;
}

function routeP95(record, name) {
  return record.measured.routes[name]?.p95 ?? null;
}

/** p95 over every message-creating request (channel, #general, DM, reply). */
function sendP95(record) {
  const merged = new Histogram();
  for (const name of ["send_channel", "send_general", "send_dm", "reply"]) {
    merged.merge(new Histogram(record.histograms?.routes?.[name] ?? {}));
  }
  return merged.quantile(0.95);
}

function mixedTables() {
  const mixed = records.filter((record) => record.scenario === "mixed" || record.scenario === "search");
  const byScenario = groupBy(
    mixed,
    (record) =>
      `${record.scenario}|${record.label ?? ""}|workload x${record.workload.rates.send / 0.2}` +
      `${record.deflate === false ? ", permessage-deflate off" : ""}${record.workerConfig ? `, worker ${record.workerConfig}` : ""}`,
  );
  for (const [scenarioKey, scenarioRecords] of byScenario) {
    const [scenario, label, variant] = scenarioKey.split("|");
    console.log(`\n### ${scenario}${label ? ` (${label})` : ""}, ${variant}\n`);
    console.log(
      "| Members | Runs | Sends/s | Frames/s | Req/s | Delivery p50 / p95 / p99 ms | Send p95 ms | Read p95 ms | History p95 ms | Members-list p95 ms | Errors | 429 | Dropped | Server CPU % | Busiest thread % (max) | RSS MiB | Gen CPU % max | Gen lag p99 ms max | Load1 |",
    );
    console.log("|" + " --- |".repeat(20));
    let knee = null;
    const steps = [...groupBy(scenarioRecords, (record) => record.members)].sort((a, b) => a[0] - b[0]);
    for (const [members, runs] of steps) {
      const delivery = (q) => cell(runs.map((record) => record.measured.delivery.all?.[q] ?? null), 0);
      const errors = runs.map((record) => record.measured.errors);
      // No accepted send means nothing to check: show "-" rather than 0.
      const dropped = runs.map((record) => (record.measured.expectedDeliveries === 0 ? null : record.measured.droppedDeliveries));
      const p95 = median(runs.map((record) => record.measured.delivery.all?.p95 ?? null));
      if (knee === null && ((p95 ?? 0) > threshold || median(errors) > 0 || (median(dropped) ?? 0) > 0)) {
        knee = members;
      }
      console.log(
        `| ${members} | ${runs.length} | ${cell(runs.map((record) => record.measured.sendsPerSecond), 1)} | ${cell(runs.map((record) => record.measured.framesPerSecond))} | ${cell(runs.map((record) => record.measured.requestsPerSecond))} | ` +
          `${delivery("p50")} / ${delivery("p95")} / ${delivery("p99")} | ` +
          `${cell(runs.map(sendP95))} | ` +
          `${cell(runs.map((record) => routeP95(record, "read")))} | ${cell(runs.map((record) => routeP95(record, "history")))} | ${cell(runs.map((record) => routeP95(record, "members")))} | ` +
          `${cell(errors)} | ${cell(runs.map((record) => record.measured.rateLimited))} | ${cell(dropped)} | ` +
          `${cell(runs.map((record) => record.resources.serverCpuPct?.mean))} | ${cell(runs.map((record) => record.resources.topThreadPct?.mean))} (${cell(runs.map((record) => record.resources.topThreadPct?.max))}) | ` +
          `${cell(runs.map((record) => record.resources.rssMiB.end))} | ${cell(runs.map((record) => Math.max(...record.measured.generators.map((gen) => gen.cpuPct))))} | ` +
          `${cell(runs.map((record) => Math.max(...record.measured.generators.map((gen) => gen.eventLoopP99Ms))), 1)} | ${cell(runs.map((record) => record.resources.load1?.mean), 1)} |`,
      );
    }
    console.log(
      knee === null
        ? `\nNo step passed ${threshold} ms p95 delivery or showed errors or dropped deliveries.`
        : `\nKnee: ${knee} Members (first step with median p95 delivery above ${threshold} ms, errors, or dropped deliveries).`,
    );
    const search = scenarioRecords.filter((record) => record.measured.routes.search !== undefined);
    if (search.length > 0) {
      console.log("\n| Members | Search p50 / p95 / p99 ms | Search requests |");
      console.log("| --- | --- | --- |");
      for (const [members, runs] of groupBy(search, (record) => record.members)) {
        const route = (q) => cell(runs.map((record) => record.measured.routes.search[q]));
        console.log(`| ${members} | ${route("p50")} / ${route("p95")} / ${route("p99")} | ${cell(runs.map((record) => record.measured.routes.search.n))} |`);
      }
    }
  }
}

function burstTable() {
  const burst = records.filter((record) => record.scenario === "burst");
  if (burst.length === 0) {
    return;
  }
  for (const [members, memberRecords] of groupBy(burst, (record) => record.members)) {
    console.log(`\n### burst: one Member posting to #general with ${members} connected Members\n`);
    console.log("| Offered msg/s | Runs | Accepted msg/s | Frames/s | Delivery p50 / p95 / p99 ms | Send p95 ms | Errors | Dropped | Busiest thread % | Gen CPU % max |");
    console.log("|" + " --- |".repeat(10));
    for (const [rate, runs] of [...groupBy(memberRecords, (record) => record.offeredRate)].sort((a, b) => a[0] - b[0])) {
      const delivery = (q) => cell(runs.map((record) => record.measured.delivery.all?.[q] ?? null));
      console.log(
        `| ${rate} | ${runs.length} | ${cell(runs.map((record) => record.measured.sendsPerSecond), 1)} | ${cell(runs.map((record) => record.measured.framesPerSecond))} | ` +
          `${delivery("p50")} / ${delivery("p95")} / ${delivery("p99")} | ${cell(runs.map((record) => routeP95(record, "send_general")))} | ` +
          `${cell(runs.map((record) => record.measured.errors))} | ${cell(runs.map((record) => record.measured.droppedDeliveries))} | ` +
          `${cell(runs.map((record) => record.resources.topThreadPct?.mean))} | ${cell(runs.map((record) => Math.max(...record.measured.generators.map((gen) => gen.cpuPct))))} |`,
      );
    }
  }
}

function idleTables() {
  for (const record of records.filter((item) => item.scenario === "idle")) {
    console.log(`\n### idle sockets (${record.at})\n`);
    console.log("| State | Sockets | workerd RSS MiB | workerd fds |");
    console.log("| --- | --- | --- | --- |");
    for (const sample of record.samples) {
      console.log(`| ${sample.label} | ${sample.connected} | ${sample.rssMiB} | ${sample.fds} |`);
    }
    console.log(`\nRSS growth per added socket, KiB, by segment: ${record.rssKiBPerSocketBySegment.join(", ")}`);
  }
  for (const record of records.filter((item) => item.scenario === "hibernation")) {
    console.log(`\n### hibernation probe (${record.at})\n`);
    console.log(
      `Durable Object constructor runs: ${record.constructorRunsAfterConnect} after connecting ${record.socketsOpened} sockets, ` +
        `${record.constructorRunsAfterIdle120s} after 120 s idle, ${record.constructorRunsAfterSend} after one send. ` +
        `RSS ${record.rssMiBConnected} MiB connected, ${record.rssMiBAfterIdle} MiB after idle. ` +
        `Send after idle: HTTP ${record.sendStatusAfterIdle}, ${record.framesReceivedAfterIdleSend} frames received, ${record.socketsStillOpen} sockets still open.`,
    );
  }
}

const machines = [...new Set(records.map((record) => JSON.stringify(record.machine)).filter(Boolean))];
console.log(`Records: ${records.length} from ${files.length} file(s). Machine: ${machines.join("; ")}`);
mixedTables();
burstTable();
idleTables();
