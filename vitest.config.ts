import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

import { EvenShards } from "./test/shards.ts";

// Several sessions often test on one machine, and by default each takes every core. More than 8 workers don't make a
// suite faster, because its longest files decide when it ends, but each worker holds a Node process and often a
// workerd. VITEST_MAX_WORKERS and --maxWorkers still win.
const MAX_WORKERS = 8;

export default defineConfig({
  test: {
    environment: "node",
    maxWorkers: Math.min(MAX_WORKERS, Math.max(1, availableParallelism() - 1)),
    include: [
      "test/unit/**/*.test.ts",
      "test/integration/**/*.test.ts",
      "test/harness/**/*.test.ts",
    ],
    sequence: { sequencer: EvenShards },
    globalSetup: ["./test/global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
