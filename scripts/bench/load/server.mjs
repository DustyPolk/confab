// Boots the built app under the pinned workerd binary exactly like
// test/harness/app.ts does (same binary resolution, same wrangler.jsonc, same
// flags, random port, temp data dir), but streams stdout to a file instead of
// holding every log line in memory, and exposes /proc sampling for the pid.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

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

export function reservePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Starts workerd on `dataDir` with `env` bindings. Resolves once /api/health
 * answers 200. Returns { baseUrl, pid, stop, onStdoutLine, exited }.
 */
export async function startServer({ dataDir, workDir, env, port: fixedPort, logFile, onStdoutLine, configPath, inspectorPort }) {
  const port = fixedPort ?? (await reservePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  await mkdir(dataDir, { recursive: true });
  const envFile = path.join(workDir, "app.env");
  const values = { APP_URL: baseUrl, ...env };
  await writeFile(envFile, `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n")}\n`);
  const child = spawn(
    resolveWorkerdBinary(),
    [
      "serve",
      configPath ?? path.join(REPO_ROOT, "wrangler.jsonc"),
      "--experimental",
      ...(inspectorPort === undefined ? [] : [`--inspector-addr=127.0.0.1:${inspectorPort}`]),
      `--data-dir=${dataDir}`,
      `--env-file=${envFile}`,
      `--socket-addr=http=127.0.0.1:${port}`,
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  const log = logFile === undefined ? null : createWriteStream(logFile, { flags: "a" });
  const lineListeners = new Set(onStdoutLine === undefined ? [] : [onStdoutLine]);
  let pending = "";
  let stderrTail = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    log?.write(chunk);
    if (lineListeners.size === 0) {
      return;
    }
    pending += chunk;
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      for (const listener of lineListeners) {
        listener(line);
      }
      newline = pending.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    log?.write(chunk);
    stderrTail = (stderrTail + chunk).slice(-4000);
  });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const killOnExit = () => child.kill("SIGKILL");
  process.once("exit", killOnExit);

  const deadline = Date.now() + 30_000;
  let healthy = false;
  while (!healthy) {
    if (child.exitCode !== null) {
      throw new Error(`workerd exited during startup:\n${stderrTail}`);
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`workerd did not become healthy:\n${stderrTail}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) });
      await response.arrayBuffer();
      healthy = response.status === 200;
    } catch {
      // not listening yet
    }
    if (!healthy) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  return {
    baseUrl,
    port,
    pid: child.pid,
    exited,
    onStdoutLine(listener) {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    async stop() {
      process.off("exit", killOnExit);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        await exited;
        clearTimeout(timer);
      }
      await new Promise((resolve) => (log === null ? resolve() : log.end(resolve)));
    },
  };
}

const CLOCK_TICKS = 100; // getconf CLK_TCK on Linux

/** Cumulative CPU seconds (user+system, all threads) and RSS bytes for a pid. */
export function readProcStats(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // fields[11] = utime, fields[12] = stime (0-based after the comm field), fields[17] = num_threads
    const cpuSeconds = (Number(fields[11]) + Number(fields[12])) / CLOCK_TICKS;
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
    return { cpuSeconds, rssBytes: rssKb * 1024, threads: Number(fields[17]), fds: readdirSync(`/proc/${pid}/fd`).length };
  } catch {
    return null;
  }
}

/**
 * Per-thread CPU seconds for a pid: { tid: { name, cpuSeconds } }. Used to show
 * whether one workerd thread (the Durable Object's isolate) is pegged.
 */
export function readThreadStats(pid) {
  const result = {};
  try {
    for (const tid of readdirSync(`/proc/${pid}/task`)) {
      try {
        const stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
        const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        result[tid] = { name, cpuSeconds: (Number(fields[11]) + Number(fields[12])) / CLOCK_TICKS };
      } catch {
        // thread exited
      }
    }
  } catch {
    // process exited
  }
  return result;
}
