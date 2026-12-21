import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { ensureBuilt } from "./build";
import { writeCapnpLaunch } from "./capnp-launch";
import { HttpClient, type HttpClientOptions } from "./http";
import { LogCapture, type WaitForLogOptions } from "./logs";
import { PROJECT_ROOT } from "./paths";
import { pollUntil } from "./poll";

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_TIMEOUT_MS = 10_000;
/**
 * workerd drains open connections on SIGTERM, so a browser page or WebSocket
 * that is still open holds it for the whole stop timeout. When stop() deletes
 * the data directory anyway, there is nothing to flush and no reason to wait.
 */
const DISCARDED_DATA_STOP_TIMEOUT_MS = 500;
const DEFAULT_HEALTH_PATH = "/api/health";
const STARTUP_ATTEMPTS = 3;

export type LogStreamName = "stdout" | "stderr" | "combined";

export interface AppLogs {
  stdout: LogCapture;
  stderr: LogCapture;
  combined: LogCapture;
}

export interface StartAppOptions {
  /**
   * Extra string bindings written to the workerd env file. They override the
   * defaults (APP_URL pointing at the random port, ENVIRONMENT=test).
   */
  env?: Record<string, string>;
  /**
   * Reuse an existing data directory instead of creating a fresh temporary
   * one. Useful for restart and restore tests; a caller-provided directory is
   * never deleted by stop().
   */
  dataDir?: string;
  startupTimeoutMs?: number;
  /** Wait between SIGTERM and SIGKILL. Short by default when stop() deletes the data directory. */
  stopTimeoutMs?: number;
  /** Keep the temporary directory after stop() for debugging. */
  keepDataDir?: boolean;
  /**
   * Fixed listen port. Used by reconnect tests that restart workerd on the same
   * origin; defaults to a freshly reserved random port.
   */
  port?: number;
  /**
   * Launch this app under the generated Cap'n Proto config (see
   * `capnp-launch.ts`) whose outbound network reaches local addresses and
   * trusts `trustedCaPem`, so it can talk to the fake SMTP server. Every app
   * that omits this keeps the production `wrangler.jsonc` launch, which cannot.
   */
  mail?: { trustedCaPem?: string };
}

export interface RunningApp {
  readonly baseUrl: string;
  readonly port: number;
  readonly dataDir: string;
  /** Temporary directory for this run (data directory when owned, plus env file). */
  readonly tempDir: string;
  readonly envFile: string;
  readonly pid: number | undefined;
  readonly logs: AppLogs;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly process: ChildProcess;
  url(pathOrUrl: string): string;
  /** Creates a cookie-jar HTTP client; each call gets a fresh jar unless one is passed. */
  client(options?: HttpClientOptions): HttpClient;
  waitForLog(
    pattern: RegExp | string,
    options?: WaitForLogOptions & { stream?: LogStreamName },
  ): Promise<string>;
  isRunning(): boolean;
  /** Gracefully stops workerd (SIGTERM, then SIGKILL) and cleans up temporary state. */
  stop(): Promise<void>;
}

export class AppStartupError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly retryable: boolean;

  constructor(message: string, logs: { stdout: string; stderr: string }, retryable = false) {
    const tail = logs.stderr.length > 4000 ? logs.stderr.slice(-4000) : logs.stderr;
    super(
      `${message}\n--- captured stdout ---\n${logs.stdout || "(empty)"}\n--- captured stderr ---\n${tail || "(empty)"}`,
    );
    this.name = "AppStartupError";
    this.stdout = logs.stdout;
    this.stderr = logs.stderr;
    this.retryable = retryable;
  }
}

function workerdPackageName(): string {
  const table: Record<string, Record<string, string>> = {
    linux: {
      x64: "@cloudflare/workerd-linux-64",
      arm64: "@cloudflare/workerd-linux-arm64",
    },
    darwin: {
      x64: "@cloudflare/workerd-darwin-64",
      arm64: "@cloudflare/workerd-darwin-arm64",
    },
    win32: {
      x64: "@cloudflare/workerd-windows-64",
      arm64: "@cloudflare/workerd-windows-64",
    },
  };
  const pkg = table[process.platform]?.[process.arch];
  if (pkg === undefined) {
    throw new Error(`workerd is not available for platform ${process.platform}/${process.arch}.`);
  }
  return pkg;
}

/**
 * Resolves the pinned native workerd binary directly (not the npm shim, which
 * spawns a child process that signals to the shim do not reach).
 */
export function resolveWorkerdBinary(): string {
  const require = createRequire(import.meta.url);
  const pkg = workerdPackageName();
  // Resolve the platform package from workerd's own location. With pnpm's
  // isolated node_modules the optional platform package is nested under the
  // workerd package rather than hoisted to the project root.
  const workerdRequire = createRequire(require.resolve("workerd/package.json"));
  const packageJson = workerdRequire.resolve(`${pkg}/package.json`);
  const binary = path.join(
    path.dirname(packageJson),
    "bin",
    process.platform === "win32" ? "workerd.exe" : "workerd",
  );
  if (!existsSync(binary)) {
    throw new Error(`Pinned workerd binary not found at ${binary}. Run pnpm install first.`);
  }
  return binary;
}

function formatEnvFile(values: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid env binding name: ${JSON.stringify(key)}`);
    }
    if (/[\r\n]/.test(value)) {
      throw new Error(`Env binding ${key} must be a single line`);
    }
    lines.push(`${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Could not reserve a local port for the app."));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve(port);
        }
      });
    });
  });
}

function createLogs(): AppLogs {
  return {
    stdout: new LogCapture("stdout"),
    stderr: new LogCapture("stderr"),
    combined: new LogCapture("combined"),
  };
}

function attachPipes(child: ChildProcess, logs: AppLogs): void {
  if (child.stdout === null || child.stderr === null) {
    throw new Error("workerd stdio pipes were not created.");
  }
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    logs.stdout.append(chunk);
    logs.combined.append(chunk);
  });
  child.stderr.on("data", (chunk: string) => {
    logs.stderr.append(chunk);
    logs.combined.append(chunk);
  });
}

async function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve();
    }, timeoutMs);
    timer.unref();
    child.once("exit", onExit);
  });
}

function isAddressInUse(stderrText: string): boolean {
  return /address already in use|EADDRINUSE/i.test(stderrText);
}

async function startAppOnce(options: StartAppOptions): Promise<RunningApp> {
  await ensureBuilt();

  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const ownsDataDir = options.dataDir === undefined;
  const discardsData = ownsDataDir && options.keepDataDir !== true;
  const stopTimeoutMs =
    options.stopTimeoutMs ??
    (discardsData ? DISCARDED_DATA_STOP_TIMEOUT_MS : DEFAULT_STOP_TIMEOUT_MS);
  const tempDir = await mkdtemp(path.join(tmpdir(), "confab-app-"));
  const dataDir = ownsDataDir ? path.join(tempDir, "data") : path.resolve(options.dataDir ?? "");
  const envFile = path.join(tempDir, "app.env");

  let child: ChildProcess | undefined;
  let logs: AppLogs | undefined;
  let exitHook: (() => void) | undefined;

  const removeTempDir = async (): Promise<void> => {
    if (options.keepDataDir === true) {
      return;
    }
    await rm(tempDir, { recursive: true, force: true });
  };

  try {
    await mkdir(dataDir, { recursive: true });
    if (
      options.port !== undefined &&
      (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535)
    ) {
      throw new Error(`Invalid fixed port: ${String(options.port)}`);
    }
    const port = options.port ?? (await reservePort());
    const baseUrl = `http://127.0.0.1:${port}`;
    const envValues: Record<string, string> = {
      APP_URL: baseUrl,
      ENVIRONMENT: "test",
      ...options.env,
    };
    await writeFile(envFile, formatEnvFile(envValues), { encoding: "utf8" });

    const binary = resolveWorkerdBinary();
    const configPath = path.join(PROJECT_ROOT, "wrangler.jsonc");
    let args: string[] = [
      "serve",
      configPath,
      "--experimental",
      `--data-dir=${dataDir}`,
      `--env-file=${envFile}`,
      `--socket-addr=http=127.0.0.1:${port}`,
    ];
    let cwd = PROJECT_ROOT;
    // CONFAB_TEST_LAUNCH=capnp runs any suite under the generated launch, to prove it a faithful stand-in.
    const mailLaunch = options.mail ?? (process.env["CONFAB_TEST_LAUNCH"] === "capnp" ? {} : undefined);
    if (mailLaunch !== undefined) {
      const launchDir = path.join(tempDir, "capnp");
      const launch = await writeCapnpLaunch({
        dir: launchDir,
        dataDir,
        port,
        env: envValues,
        trustedCaPem: mailLaunch.trustedCaPem,
      });
      args = [...launch.args];
      cwd = launchDir;
    }

    logs = createLogs();
    child = spawn(
      binary,
      args,
      {
        cwd,
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const startedChild = child;
    const startedLogs = logs;
    attachPipes(startedChild, startedLogs);

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      startedChild.once("exit", (code, signal) => resolve({ code, signal }));
    });

    exitHook = (): void => {
      if (startedChild.exitCode === null && startedChild.signalCode === null) {
        startedChild.kill("SIGKILL");
      }
    };
    process.once("exit", exitHook);

    // Poll /api/health until the app is ready. If workerd exits early (bad
    // config, port collision) the abort fires immediately with its logs.
    const abortController = new AbortController();
    void exited.then((info) => {
      abortController.abort(
        new AppStartupError(
          `workerd exited before ${DEFAULT_HEALTH_PATH} became healthy (${info.signal ?? `exit code ${String(info.code)}`}).`,
          { stdout: startedLogs.stdout.text, stderr: startedLogs.stderr.text },
          isAddressInUse(startedLogs.stderr.text),
        ),
      );
    });

    try {
      await pollUntil(
        async () => {
          const response = await fetch(`${baseUrl}${DEFAULT_HEALTH_PATH}`, {
            signal: AbortSignal.timeout(1_000),
          });
          await response.arrayBuffer();
          return response.status === 200;
        },
        {
          timeoutMs: startupTimeoutMs,
          intervalMs: 50,
          description: `${DEFAULT_HEALTH_PATH} readiness on ${baseUrl}`,
          signal: abortController.signal,
        },
      );
    } catch (error) {
      if (error instanceof AppStartupError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new AppStartupError(`App did not become ready: ${message}`, {
        stdout: startedLogs.stdout.text,
        stderr: startedLogs.stderr.text,
      });
    }

    let stopPromise: Promise<void> | undefined;
    const stop = (): Promise<void> => {
      stopPromise ??= (async () => {
        if (exitHook !== undefined) {
          process.off("exit", exitHook);
          exitHook = undefined;
        }
        if (startedChild.exitCode === null && startedChild.signalCode === null) {
          startedChild.kill("SIGTERM");
          const timedOut = await Promise.race([
            exited.then(() => false),
            new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolve(true), stopTimeoutMs);
              timer.unref();
            }),
          ]);
          if (timedOut && startedChild.exitCode === null && startedChild.signalCode === null) {
            startedChild.kill("SIGKILL");
            await exited;
          }
        }
        await removeTempDir();
      })();
      return stopPromise;
    };

    return {
      baseUrl,
      port,
      dataDir,
      tempDir,
      envFile,
      pid: startedChild.pid,
      logs: startedLogs,
      exited,
      process: startedChild,
      url: (pathOrUrl: string) => new URL(pathOrUrl, `${baseUrl}/`).toString(),
      client: (clientOptions?: HttpClientOptions) => new HttpClient(baseUrl, clientOptions),
      waitForLog: (pattern, logOptions) => {
        const stream: LogStreamName = logOptions?.stream ?? "combined";
        return startedLogs[stream].waitFor(pattern, logOptions);
      },
      isRunning: () => startedChild.exitCode === null && startedChild.signalCode === null,
      stop,
    };
  } catch (error) {
    if (exitHook !== undefined) {
      process.off("exit", exitHook);
    }
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitForProcessExit(child, 2_000);
    }
    await removeTempDir();
    if (error instanceof AppStartupError) {
      throw error;
    }
    throw new AppStartupError(error instanceof Error ? error.message : String(error), {
      stdout: logs?.stdout.text ?? "",
      stderr: logs?.stderr.text ?? "",
    });
  }
}

/**
 * Starts the production-style built app (dist/worker + dist/web) under the
 * pinned workerd binary on a random local port with a fresh temporary data
 * directory. Captures stdout/stderr and waits for /api/health to report ready.
 */
export async function startApp(options: StartAppOptions = {}): Promise<RunningApp> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= STARTUP_ATTEMPTS; attempt += 1) {
    try {
      return await startAppOnce(options);
    } catch (error) {
      lastError = error;
      const retryable = error instanceof AppStartupError && error.retryable;
      if (!retryable || attempt === STARTUP_ATTEMPTS) {
        throw error;
      }
    }
  }
  throw lastError;
}
