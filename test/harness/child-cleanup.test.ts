import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { PROJECT_ROOT } from "./paths";
import { pollUntil } from "./poll";

const MODULE = pathToFileURL(path.join(PROJECT_ROOT, "test/harness/child-cleanup.ts")).href;

/** Starts a child that outlives its parent unless killWithProcess ends it, and prints its PID. */
function parentScript(end: string): string {
  return `
    import { spawn } from "node:child_process";
    import { killWithProcess } from ${JSON.stringify(MODULE)};
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    killWithProcess(child);
    console.log(child.pid);
    ${end}
  `;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function endParent(end: string, signal?: NodeJS.Signals) {
  const parent = spawn(process.execPath, ["--input-type=module", "-e", parentScript(end)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(parent, "exit");
  const [output] = (await once(parent.stdout, "data")) as [Buffer];
  const childPid = Number(output.toString());
  expect(childPid).toBeGreaterThan(0);
  if (signal !== undefined) {
    parent.kill(signal);
  }
  const [code, endedBy] = (await exited) as [number | null, NodeJS.Signals | null];
  try {
    await pollUntil(() => !isRunning(childPid), {
      timeoutMs: 5_000,
      description: "the child of the ended process to end",
    });
  } finally {
    if (isRunning(childPid)) {
      process.kill(childPid, "SIGKILL");
    }
  }
  return { code, endedBy };
}

describe("killWithProcess", () => {
  it("ends the child when SIGTERM ends the process, as Vitest does with its workers", async () => {
    expect(await endParent("setInterval(() => {}, 1000);", "SIGTERM")).toEqual({
      code: null,
      endedBy: "SIGTERM",
    });
  });

  it("ends the child when the process exits by itself", async () => {
    expect(await endParent("setTimeout(() => process.exit(3), 50);")).toEqual({
      code: 3,
      endedBy: null,
    });
  });
});
