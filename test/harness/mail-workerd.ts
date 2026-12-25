import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { build } from "esbuild";

import { resolveWorkerdBinary } from "./app";
import { killWithProcess } from "./child-cleanup";
import { LogCapture } from "./logs";
import { PROJECT_ROOT } from "./paths";
import { pollUntil } from "./poll";

export interface MailWorkerdOptions {
  /** String bindings, such as `SMTP_HOST`. */
  readonly env: Record<string, string>;
  /** PEM of a CA the Worker's outbound network should trust, in addition to browser CAs. */
  readonly trustedCaPem?: string;
}

export interface RunningMailWorkerd {
  readonly url: string;
  readonly logs: LogCapture;
  stop(): Promise<void>;
}

const ENTRY = path.join(PROJECT_ROOT, "test", "mail-worker", "entry.ts");

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("could not reserve a port"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

/** A Cap'n Proto text literal. JSON string syntax is a subset of it for the ASCII values used here. */
function capnpText(value: string): string {
  if (!/^[\x20-\x7e]*$/.test(value)) {
    throw new Error("test bindings must be printable ASCII");
  }
  return JSON.stringify(value);
}

/**
 * Runs a Worker that contains only the mail module in real workerd, under a
 * Cap'n Proto config whose outbound network may reach local addresses and
 * trusts the given test CA. The production launch (`wrangler.jsonc`) cannot
 * do either, which is why the app itself cannot reach a local fake server.
 */
export async function startMailWorkerd(options: MailWorkerdOptions): Promise<RunningMailWorkerd> {
  const dir = await mkdtemp(path.join(tmpdir(), "confab-mail-workerd-"));
  const port = await reservePort();
  await build({
    absWorkingDir: PROJECT_ROOT,
    entryPoints: [ENTRY],
    outfile: path.join(dir, "worker.js"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:sockets"],
    logLevel: "silent",
  });
  const trusted =
    options.trustedCaPem === undefined
      ? ""
      : `, trustedCertificates = [embed "ca.pem"]`;
  if (options.trustedCaPem !== undefined) {
    await writeFile(path.join(dir, "ca.pem"), options.trustedCaPem);
  }
  const bindings = Object.entries(options.env)
    .map(([name, value]) => `(name = ${capnpText(name)}, text = ${capnpText(value)})`)
    .join(", ");
  await writeFile(
    path.join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-12-01",
      bindings = [${bindings}],
      globalOutbound = "net",
    )),
    (name = "net", network = (
      allow = ["public", "local"],
      tlsOptions = (trustBrowserCas = true${trusted}),
    )),
  ],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);
`,
  );

  const logs = new LogCapture("combined");
  const child: ChildProcess = spawn(resolveWorkerdBinary(), ["serve", path.join(dir, "config.capnp")], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  killWithProcess(child);
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => logs.append(chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => logs.append(chunk));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    }
    await rm(dir, { recursive: true, force: true });
  };

  try {
    await pollUntil(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`workerd exited early:\n${logs.text}`);
        }
        try {
          await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
          return true;
        } catch {
          return false;
        }
      },
      { timeoutMs: 10_000, intervalMs: 50, description: "mail worker readiness" },
    );
  } catch (error) {
    await stop();
    throw error;
  }
  return { url: `http://127.0.0.1:${port}`, logs, stop };
}
