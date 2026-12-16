import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { PROJECT_ROOT } from "./paths";

export const BUILT_WORKER = path.join(PROJECT_ROOT, "dist", "worker", "index.js");
export const BUILT_SPA = path.join(PROJECT_ROOT, "dist", "web", "index.html");

export function isBuilt(): boolean {
  return existsSync(BUILT_WORKER) && existsSync(BUILT_SPA);
}

/** Runs the production-style build (scripts/build.mjs) in a child Node process. */
export function buildApp(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/build.mjs"], {
      cwd: PROJECT_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      output += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`App build failed (${signal ?? `exit code ${String(code)}`}):\n${output}`));
      }
    });
  });
}

let inFlight: Promise<void> | undefined;

/** Builds the app if its output is missing. Concurrent calls share one build. */
export async function ensureBuilt(): Promise<void> {
  if (isBuilt()) {
    return;
  }
  inFlight ??= buildApp().finally(() => {
    inFlight = undefined;
  });
  await inFlight;
}
