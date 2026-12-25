import type { ChildProcess } from "node:child_process";

const running = new Set<ChildProcess>();
let installed = false;

function killRunning(): void {
  for (const child of running) {
    child.kill("SIGKILL");
  }
  running.clear();
}

/**
 * Kills `child` when this process ends, so that a test that fails before its
 * `stop()` leaves no server behind. Vitest ends its workers with SIGTERM, and
 * Node emits no `exit` event for a signal that nothing handles.
 */
export function killWithProcess(child: ChildProcess): void {
  running.add(child);
  child.once("exit", () => running.delete(child));
  if (installed) {
    return;
  }
  installed = true;
  process.once("exit", killRunning);
  process.once("SIGTERM", () => {
    killRunning();
    // Without another listener, the signal still ends this process.
    if (process.listenerCount("SIGTERM") === 0) {
      process.kill(process.pid, "SIGTERM");
    }
  });
}
