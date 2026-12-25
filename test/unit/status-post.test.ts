import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildStatus } from "../../scripts/lib/backup-status.mjs";
import { stopBoundMs, stopTimeoutWarnings } from "../../scripts/lib/destination-config.mjs";
import { STATUS_POST_LIMIT_MS, STATUS_POST_RUN_TIMEOUT_MS, STATUS_POST_SCRIPT, postBackupStatus } from "../../scripts/lib/status-post.mjs";

const TOKEN = "status-post-secret-token-0123456789abcdef";
const IMAGE = "node:test";
const AT = "2026-12-20T03:00:10.000Z";
const STATUS = buildStatus({
  previous: null,
  now: AT,
  local: { outcome: "failed", failureCode: "copy_failed", durationMs: 1 },
  attempts: [],
  configuredIds: [],
});

let tmp = "";
let tokenFile = "";
let logs: string[] = [];
const logger = { info: (line: string) => logs.push(line), warn: (line: string) => logs.push(line), error: (line: string) => logs.push(line) };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "confab-status-post-"));
  tokenFile = path.join(tmp, "status.token");
  fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  logs = [];
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface FakeRun {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  /** The docker client never ends until the container is removed. */
  hang?: boolean;
}

function fakeDocker(run: FakeRun = {}) {
  const calls: { command: string; args: string[]; input: string }[] = [];
  const removed: string[] = [];
  let child: (EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough }) | null = null;
  const spawnProcess = (command: string, args: string[]) => {
    const call = { command, args, input: "" };
    calls.push(call);
    child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on("data", (chunk) => (call.input += chunk));
    const current = child;
    if (run.hang !== true) {
      setImmediate(() => {
        current.stdout.end(run.stdout ?? '{"status":204}\n');
        current.stderr.end(run.stderr ?? "");
        setImmediate(() => current.emit("close", run.exitCode === undefined ? 0 : run.exitCode));
      });
    }
    return current;
  };
  const removeContainerNamed = (name: string) => {
    removed.push(name);
    if (run.hang === true) setImmediate(() => child?.emit("close", null));
  };
  return { calls, removed, spawnProcess, removeContainerNamed };
}

type Overrides = Partial<Parameters<typeof postBackupStatus>[0]>;
const post = (docker: ReturnType<typeof fakeDocker>, overrides: Overrides = {}) =>
  postBackupStatus({
    env: { CONFAB_BACKUP_STATUS_TOKEN_FILE: tokenFile },
    status: STATUS,
    project: () => ({ rendered: { networks: { backend: { name: "confab_backend" } } }, projectName: "confab" }),
    image: IMAGE,
    signal: null,
    logger,
    ensureImage: async () => true,
    spawnProcess: docker.spawnProcess,
    removeContainerNamed: docker.removeContainerNamed,
    ...overrides,
  });

describe("postBackupStatus", () => {
  it("does nothing without a token file", async () => {
    const docker = fakeDocker();
    expect(await post(docker, { env: {} })).toBe("off");
    expect(docker.calls).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("runs a locked-down container on the backend network with only the token file and the script, read-only, and never the token", async () => {
    const docker = fakeDocker();
    expect(await post(docker)).toBe("posted");
    const { args } = docker.calls[0]!;
    const value = (flag: string) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]!] : []));
    expect(args.slice(0, 5)).toEqual(["run", "--rm", "--interactive", "--pull", "never"]);
    expect(args).not.toContain("--tty");
    expect(args).toContain("--read-only");
    expect(value("--cap-drop")).toEqual(["ALL"]);
    expect(value("--security-opt")).toEqual(["no-new-privileges"]);
    expect(value("--network")).toEqual(["confab_backend"]);
    expect(value("--user")).toEqual([`${process.getuid!()}:${process.getgid!()}`]);
    expect(value("--mount")).toEqual([
      `type=bind,source=${tokenFile},target=/in/token,readonly`,
      `type=bind,source=${STATUS_POST_SCRIPT},target=/post/status-post-helper.mjs,readonly`,
    ]);
    for (const flag of ["-v", "--volume", "--volumes-from", "-e", "--env", "--env-file", "--privileged", "--cap-add"]) {
      expect(args, flag).not.toContain(flag);
    }
    expect(args.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(JSON.parse(docker.calls[0]!.input)).toEqual({ drill: null, status: STATUS });
    expect(docker.removed).toEqual([]);
  });

  it("says which destination a drill's post is about", async () => {
    const docker = fakeDocker();
    expect(await post(docker, { drill: "NAS" })).toBe("posted");
    expect(JSON.parse(docker.calls[0]!.input)).toEqual({ drill: "NAS", status: STATUS });
  });

  it.each([
    ["a group-readable mode", () => fs.chmodSync(tokenFile, 0o640), /has mode 0640/],
    ["an empty file", () => fs.writeFileSync(tokenFile, ""), /is empty/],
    ["a missing file", () => fs.rmSync(tokenFile), /does not exist/],
    ["a symbolic link", () => {
      fs.renameSync(tokenFile, `${tokenFile}.real`);
      fs.symlinkSync(`${tokenFile}.real`, tokenFile);
    }, /is a symbolic link/],
    ["a directory", () => {
      fs.rmSync(tokenFile);
      fs.mkdirSync(tokenFile, 0o700);
    }, /is not a regular file/],
  ])("starts no container for a token file that is %s", async (_label, spoil, reason) => {
    spoil();
    const docker = fakeDocker();
    expect(await post(docker)).toBe("failed");
    expect(docker.calls).toEqual([]);
    expect(logs.join("\n")).toMatch(reason);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("starts no container for a token file another account owns", async () => {
    const docker = fakeDocker();
    const real = process.getuid!;
    process.getuid = () => real() + 1;
    try {
      expect(await post(docker)).toBe("failed");
    } finally {
      process.getuid = real;
    }
    expect(docker.calls).toEqual([]);
    expect(logs.join("\n")).toMatch(/is not owned by the account/);
  });

  it.each([
    [{ stdout: '{"status":404}\n' }, /refused it \(404\)/],
    [{ stdout: '{"status":500}\n' }, /answered HTTP 500/],
    [{ stdout: '{"error":"unreachable"}\n' }, /did not answer/],
    [{ stdout: '{"error":"toString"}\n' }, /not one this script knows/],
    [{ stdout: "", stderr: "docker: network confab_backend not found.\n", exitCode: 125 }, /exited 125: docker: network/],
    [{ stdout: "", exitCode: null }, /exited null/],
  ] as const)("says why a post failed and does not throw: %o", async (run, reason) => {
    const docker = fakeDocker(run);
    expect(await post(docker)).toBe("failed");
    expect(logs.join("\n")).toMatch(reason);
    // A run that did not end well leaves no container behind.
    if ("exitCode" in run) expect(docker.removed.length).toBeGreaterThan(0);
  });

  it("names every cause of a 404, because the Worker gives none", async () => {
    await post(fakeDocker({ stdout: '{"status":404}\n' }));
    for (const cause of [/BACKUP_STATUS_TOKEN_SHA256/, /recreated since/, /BACKUP_STATUS_RATE_LIMIT_MAX/, /same Confab version/]) {
      expect(logs.join("\n")).toMatch(cause);
    }
  });

  describe("with a container that does not finish", () => {
    // Only the limit's timer and the clock are faked, so the test need not wait out the real limit.
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
    afterEach(() => void vi.useRealTimers());

    /** Runs a post up to its limit, checks that it has not given up before then, and returns its result. */
    async function postUntilLimit(posting: Promise<string>, stopped: () => number) {
      await vi.advanceTimersByTimeAsync(STATUS_POST_RUN_TIMEOUT_MS - 1);
      expect(vi.getTimerCount()).toBe(1);
      expect(stopped()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      return posting;
    }

    it("removes it, and reports it", async () => {
      const docker = fakeDocker({ hang: true });
      expect(await postUntilLimit(post(docker), () => docker.removed.length)).toBe("failed");
      expect(docker.removed[0]).toMatch(/^confab-status-post-[0-9a-f]{12}$/);
      expect(logs.join("\n")).toMatch(/did not finish in time/);
    });

    it("ends at its limit although removing the container does not end the docker client", async () => {
      const killed: string[] = [];
      const spawnProcess = () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: (signal: string) => {
            killed.push(signal);
            setImmediate(() => child.emit("close", null));
          },
        });
        return child;
      };
      const posting = post(fakeDocker(), { spawnProcess, removeContainerNamed: () => {} });
      expect(await postUntilLimit(posting, () => killed.length)).toBe("failed");
      expect(killed).toEqual(["SIGKILL"]);
    });
  });

  it("still posts when a signal lands while the image is checked", async () => {
    const docker = fakeDocker();
    const controller = new AbortController();
    const ensureImage = async () => {
      controller.abort("SIGTERM");
      return false;
    };
    expect(await post(docker, { signal: controller.signal, ensureImage })).toBe("posted");
  });

  it("says when the image is not there and cannot be pulled, and runs nothing", async () => {
    const docker = fakeDocker();
    expect(await post(docker, { ensureImage: async () => false })).toBe("failed");
    expect(docker.calls).toEqual([]);
    expect(logs.join("\n")).toContain("could not be pulled");
  });

  it("still posts after the run was stopped, without pulling an image", async () => {
    const docker = fakeDocker();
    const controller = new AbortController();
    controller.abort("SIGTERM");
    const ensureImage = async () => {
      throw new Error("must not pull");
    };
    expect(await post(docker, { signal: controller.signal, ensureImage })).toBe("posted");
    expect(docker.calls).toHaveLength(1);
  });

  it("does not throw when the Compose project cannot be rendered", async () => {
    const docker = fakeDocker();
    const project = () => {
      throw new Error("compose failed");
    };
    expect(await post(docker, { project })).toBe("failed");
  });

  it("is counted in the stop-time bound", () => {
    const defaults = { graceSeconds: 30, healthWaitMs: 60_000, pingMs: 10_000 };
    expect(STATUS_POST_LIMIT_MS).toBe(20_000);
    expect(stopBoundMs({ ...defaults, postMs: STATUS_POST_LIMIT_MS })).toBe(135_000);
    expect(stopTimeoutWarnings({ ...defaults, postMs: STATUS_POST_LIMIT_MS, unitTimeoutMs: 120_000 })[0]).toContain("20 s to post the status");
    const unit = fs.readFileSync(path.join(import.meta.dirname, "../../deploy/systemd/confab-backup.service"), "utf8");
    expect(Number(/^TimeoutStopSec=(\d+)s$/m.exec(unit)?.[1]) * 1000).toBeGreaterThanOrEqual(135_000);
  });
});

describe("status-post-helper.mjs", () => {
  async function helper(url: string, token = tokenFile, status = JSON.stringify(STATUS)) {
    const running = promisify(execFile)(process.execPath, ["--no-warnings", STATUS_POST_SCRIPT, url, token]);
    running.child.stdin!.on("error", () => {});
    running.child.stdin!.end(status);
    const { stdout, stderr } = await running;
    expect(stdout + stderr).not.toContain(TOKEN);
    return JSON.parse(stdout) as unknown;
  }

  it("posts its standard input with the token as a Bearer header and reports the answer", async () => {
    const seen: { authorization?: string; body: string }[] = [];
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        seen.push({ authorization: request.headers.authorization, body });
        response.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/internal/backup-status`;
    try {
      expect(await helper(url)).toEqual({ status: 204 });
      expect(seen).toEqual([{ authorization: `Bearer ${TOKEN}`, body: JSON.stringify(STATUS) }]);
    } finally {
      server.close();
    }
  });

  it("prints only fixed words when it cannot post, whatever the token file holds", async () => {
    expect(await helper("http://127.0.0.1:1/")).toEqual({ error: "unreachable" });
    fs.writeFileSync(tokenFile, `${TOKEN}\n${TOKEN}\n`);
    expect(await helper("http://127.0.0.1:1/")).toEqual({ error: "token_invalid" });
    fs.writeFileSync(tokenFile, "short");
    expect(await helper("http://127.0.0.1:1/")).toEqual({ error: "token_invalid" });
    expect(await helper("http://127.0.0.1:1/", path.join(tmp, "none"))).toEqual({ error: "token_unreadable" });
    fs.writeFileSync(tokenFile, TOKEN);
    expect(await helper("http://127.0.0.1:1/", tokenFile, "")).toEqual({ error: "status_missing" });
  });
});
