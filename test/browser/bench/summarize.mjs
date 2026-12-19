// Summarizes BENCH_OUT JSON lines from timeline-render.bench.ts, grouped by
// BENCH_LABEL: per scenario and metric, the median of the per-run medians and
// the min..max range across runs.
//   node test/browser/bench/summarize.mjs results.jsonl
import { readFileSync } from "node:fs";

const metrics = ["messageItemsMedian", "componentsMedian", "scriptMsMedian", "taskMsMedian", "commitMsMedian", "paintMsMedian"];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

const runs = process.argv
  .slice(2)
  .flatMap((file) => readFileSync(file, "utf8").split("\n"))
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line));

const byLabel = new Map();
for (const run of runs) {
  byLabel.set(run.label, [...(byLabel.get(run.label) ?? []), run]);
}

const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
for (const [label, labelRuns] of byLabel) {
  console.log(`\n${label}  (${labelRuns.length} runs)`);
  for (const scenario of Object.keys(labelRuns[0].scenarios)) {
    const cells = metrics.map((metric) => {
      const values = labelRuns
        .map((run) => run.scenarios[scenario][metric])
        .filter((v) => typeof v === "number");
      if (values.length === 0) {
        return `${metric.replace("Median", "")}=n/a`;
      }
      return `${metric.replace("Median", "")}=${fmt(median(values))} [${fmt(Math.min(...values))}..${fmt(Math.max(...values))}]`;
    });
    console.log(`  ${scenario.padEnd(20)} ${cells.join("  ")}`);
  }
}
