// Starts the pinned workerd binary on a config and data directory, the way
// test/harness/app.ts does, and waits until it answers HTTP.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";

export function resolveWorkerdBinary() {
  const pkg = {
    "linux-x64": "@cloudflare/workerd-linux-64",
    "linux-arm64": "@cloudflare/workerd-linux-arm64",
    "darwin-x64": "@cloudflare/workerd-darwin-64",
    "darwin-arm64": "@cloudflare/workerd-darwin-arm64",
  }[`${process.platform}-${process.arch}`];
  if (pkg === undefined) {
    throw new Error(`workerd is not available for ${process.platform}/${process.arch}`);
  }
  const require = createRequire(import.meta.url);
  const workerdRequire = createRequire(require.resolve("workerd/package.json"));
  const binary = path.join(path.dirname(workerdRequire.resolve(`${pkg}/package.json`)), "bin", "workerd");
  if (!existsSync(binary)) {
    throw new Error(`Pinned workerd binary not found at ${binary}. Run pnpm install first.`);
  }
  return binary;
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Starts workerd; resolves { baseUrl, pid, stop } once `probePath` answers. */
export async function startWorkerd({ configPath, dataDir, probePath = "/noop" }) {
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    resolveWorkerdBinary(),
    ["serve", configPath, "--experimental", `--data-dir=${dataDir}`, `--socket-addr=http=127.0.0.1:${port}`],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderrTail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const killOnExit = () => child.kill("SIGKILL");
  process.once("exit", killOnExit);
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`workerd exited during startup:\n${stderrTail}`);
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`workerd did not answer within 30 s:\n${stderrTail}`);
    }
    try {
      const response = await fetch(`${baseUrl}${probePath}`, { method: "POST", signal: AbortSignal.timeout(1_000) });
      await response.arrayBuffer();
      if (response.ok) {
        break;
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return {
    baseUrl,
    pid: child.pid,
    stderrTail: () => stderrTail,
    async stop() {
      process.off("exit", killOnExit);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        await exited;
        clearTimeout(timer);
      }
    },
  };
}
