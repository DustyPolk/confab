import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { BackupStatusResponse } from "../../src/shared/api";
import { STATUS_MAX_BYTES, type BackupStatus, type DrillStatus } from "../../src/shared/backup-status";
import { reportRun, withBackupLock, type RunFacts } from "../../scripts/lib/backup-run.mjs";
import { settleDrill } from "../../scripts/lib/restore-drill.mjs";
import { STATUS_POST_SCRIPT, postBackupStatus } from "../../scripts/lib/status-post.mjs";
import { completeFirstRunSetup, joinViaInvite, startApp, type HttpClient, type RunningApp } from "../harness";

const TOKEN = "backup-status-token-0123456789abcdefghij";
const TOKEN_SHA256 = createHash("sha256").update(TOKEN).digest("hex");
const PATH = "/api/internal/backup-status";
const UNKNOWN_PATH = "/api/internal/no-such-route";
const AT = "2026-12-20T03:00:10.000Z";

const STATUS: BackupStatus = {
  schemaVersion: 2,
  updatedAt: AT,
  run: { problems: [] },
  local: { lastAttemptAt: AT, lastOutcome: "ok", failureCode: null, lastSuccessAt: AT, snapshotId: "nightly-2026-12-20", bytes: 4096, durationMs: 900, mode: "online", outageMs: 0, onlineFallback: null, savedSnapshot: null },
  destinations: {
    NAS: { lastAttemptAt: AT, lastOutcome: "failed", failureCode: "repository_locked", lastSuccessAt: null, snapshotId: null, bytes: null, durationMs: 5, resticSnapshot: null, lastVerifiedAt: null },
  },
};

const PASSED: DrillStatus = { lastRunAt: "2026-12-20T05:00:00.000Z", lastOutcome: "ok", failureCode: null, lastPassedAt: "2026-12-20T05:00:00.000Z", lastPassedSnapshotId: "nightly-2026-12-20" };
const asRun = (status: unknown) => JSON.stringify({ drill: null, status });
const asDrill = (id: string, status: unknown) => JSON.stringify({ drill: id, status });

interface Sent {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Sends the body in one chunk with no Content-Length. */
  chunked?: boolean;
}

/** The whole response as bytes off the socket, with only the Date header's value removed. */
function rawResponse(app: RunningApp, path: string, { method = "POST", headers = {}, body = "", chunked = false }: Sent): Promise<string> {
  const payload = typeof body === "string" ? Buffer.from(body) : body;
  const lines = [
    `${method} ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${app.port}`,
    "Connection: close",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    ...(chunked ? ["Transfer-Encoding: chunked"] : [`Content-Length: ${payload.length}`]),
  ];
  const head = Buffer.from(`${lines.join("\r\n")}\r\n\r\n`);
  const framed = chunked ? Buffer.concat([Buffer.from(`${payload.length.toString(16)}\r\n`), payload, Buffer.from("\r\n0\r\n\r\n")]) : payload;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port: app.port });
    const received: Buffer[] = [];
    socket.on("data", (chunk) => received.push(chunk as Buffer));
    socket.on("error", reject);
    socket.on("close", () => resolve(Buffer.concat(received).toString("latin1").replace(/^date: .*$/im, "date: -")));
    socket.write(Buffer.concat([head, framed]));
  });
}

const authorized = (extra: Record<string, string> = {}): Record<string, string> => ({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...extra });

/** Asserts that the request gets exactly the response the same request to an unknown route gets. */
async function expectUnknownRoute(app: RunningApp, sent: Sent, label: string): Promise<void> {
  const [actual, unknown] = [await rawResponse(app, PATH, sent), await rawResponse(app, UNKNOWN_PATH, sent)];
  expect(unknown, label).toMatch(/^HTTP\/1\.1 404 /);
  expect(actual, label).toBe(unknown);
}

const post = (app: RunningApp, body: string | Buffer, extra: Record<string, string> = {}) => rawResponse(app, PATH, { headers: authorized(extra), body });

async function readReport(client: HttpClient): Promise<BackupStatusResponse> {
  const response = await client.get("/api/admin/backup-status");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json<BackupStatusResponse>();
}

describe("backup status route", () => {
  let app: RunningApp;
  let admin: HttpClient;

  beforeAll(async () => {
    app = await startApp({ env: { BACKUP_STATUS_TOKEN_SHA256: TOKEN_SHA256.toUpperCase(), BACKUP_STATUS_RATE_LIMIT_MAX: "1000" } });
    admin = (await completeFirstRunSetup(app)).client;
  });

  afterAll(async () => {
    await app?.stop();
  });

  it("gives an Admin no report until one is posted", async () => {
    const body = await readReport(admin);
    expect(body.report).toBeNull();
    expect(Date.parse(body.now)).not.toBeNaN();
  });

  it("stores a post that carries the token and gives it back to an Admin, replacing the one before", async () => {
    expect(await post(app, JSON.stringify({ drill: null, status: STATUS }, null, 2))).toMatch(/^HTTP\/1\.1 204 /);
    const first = await readReport(admin);
    expect(first.report?.status).toEqual(STATUS);
    expect(Date.parse(first.report!.receivedAt)).toBeLessThanOrEqual(Date.parse(first.now));

    const next: BackupStatus = { ...STATUS, run: { problems: ["settings_invalid"] } };
    expect(await post(app, asRun(next))).toMatch(/^HTTP\/1\.1 204 /);
    expect((await readReport(admin)).report?.status).toEqual(next);
  });

  it("refuses a Member with 403 and a signed-out caller as every Admin route does", async () => {
    const member = await joinViaInvite(app, admin);
    const forbidden = await member.client.get("/api/admin/backup-status");
    expect(forbidden.status).toBe(403);
    expect(forbidden.bodyText).toBe((await member.client.get("/api/admin/members")).bodyText);
    const signedOut = await app.client().get("/api/admin/backup-status");
    expect(signedOut.status).toBe(401);
    expect(signedOut.bodyText).toBe((await app.client().get("/api/admin/members")).bodyText);
  });

  it("answers a wrong, missing, or malformed token as an unknown route does", async () => {
    const body = asRun(STATUS);
    for (const authorization of [undefined, "", "Bearer", "Bearer wrong-token-wrong-token-wrong-token", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `bearer ${TOKEN}`, TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN_SHA256}`]) {
      await expectUnknownRoute(app, { headers: authorization === undefined ? {} : { Authorization: authorization }, body }, String(authorization));
    }
  });

  it("answers a request that came through the proxy as an unknown route does", async () => {
    for (const value of ["203.0.113.7", ""]) {
      await expectUnknownRoute(app, { headers: authorized({ "X-Confab-Client-Ip": value }), body: asRun(STATUS) }, `client ip ${value}`);
    }
  });

  it("answers any other method as an unknown route does, without the route table's 405 or Origin check", async () => {
    const before = (await readReport(admin)).report;
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      // With the token and a status that a POST would store.
      await expectUnknownRoute(app, { method, headers: authorized(), body: asRun(STATUS) }, method);
    }
    expect((await readReport(admin)).report).toEqual(before);
    await expectUnknownRoute(app, { headers: { Origin: "https://attacker.example" }, body: "{}" }, "foreign origin, no token");
  });

  it("accepts a body of exactly the limit and answers a longer one as an unknown route does", async () => {
    const text = asRun(STATUS);
    const atLimit = text + " ".repeat(STATUS_MAX_BYTES - Buffer.byteLength(text));
    expect(await post(app, atLimit)).toMatch(/^HTTP\/1\.1 204 /);
    await expectUnknownRoute(app, { headers: authorized(), body: `${atLimit} ` }, "one byte over, declared");
    await expectUnknownRoute(app, { headers: authorized(), body: `${atLimit} `, chunked: true }, "one byte over, chunked");
  });

  it("answers a body that is not exactly a current BackupStatus as an unknown route does, and stores nothing", async () => {
    expect(await post(app, asRun(STATUS))).toMatch(/^HTTP\/1\.1 204 /);
    const nas = STATUS.destinations.NAS!;
    const { run: _run, ...versionOne } = STATUS;
    const cases: Record<string, string | Buffer> = {
      empty: "",
      "malformed JSON": "{",
      "invalid UTF-8": Buffer.from([0x7b, 0xff, 0x7d]),
      "not an object": "[]",
      null: "null",
      "a bare status": JSON.stringify(STATUS),
      "no word on whether it is a drill": JSON.stringify({ status: STATUS }),
      "extra field beside the status": JSON.stringify({ drill: null, status: STATUS, message: "x" }),
      "a drill the status does not hold": asDrill("NAS", STATUS),
      "a drill of a destination that is not an ID": asDrill("__proto__", { ...STATUS, drills: { NAS: PASSED } }),
      "version 1": asRun({ ...versionOne, schemaVersion: 1 }),
      "unknown failure code": asRun({ ...STATUS, destinations: { NAS: { ...nas, failureCode: "made_up" } } }),
      "unknown run problem": asRun({ ...STATUS, run: { problems: ["made_up"] } }),
      "wrong type": asRun({ ...STATUS, local: { ...STATUS.local, bytes: "4096" } }),
      "negative count": asRun({ ...STATUS, local: { ...STATUS.local, durationMs: -1 } }),
      "long snapshot id": asRun({ ...STATUS, local: { ...STATUS.local, snapshotId: `nightly-2026-12-20${"x".repeat(200)}` } }),
      "free text as snapshot id": asRun({ ...STATUS, local: { ...STATUS.local, snapshotId: "/var/backups/confab" } }),
      "free text as restic id": asRun({ ...STATUS, destinations: { NAS: { ...nas, resticSnapshot: "s3:https://host/bucket" } } }),
      "long destination id": asRun({ ...STATUS, destinations: { ["A".repeat(17)]: nas } }),
      "extra field": asRun({ ...STATUS, message: "upload to s3:https://host/bucket failed" }),
      "extra destination field": asRun({ ...STATUS, destinations: { NAS: { ...nas, repository: "/mnt/nas" } } }),
    };
    for (const [label, body] of Object.entries(cases)) {
      await expectUnknownRoute(app, { headers: authorized(), body }, label);
    }
    expect((await readReport(admin)).report?.status).toEqual(STATUS);
  });

  it("adds a drill's outcome to a later run's report and never puts an older run in its place", async () => {
    const at = (day: number) => `2026-12-${day}T03:00:10.000Z`;
    const run = (day: number, lastOutcome: "ok" | "failed"): BackupStatus => ({
      ...STATUS,
      updatedAt: at(day),
      local: { ...STATUS.local, lastAttemptAt: at(day), ...(lastOutcome === "ok" ? { lastOutcome, failureCode: null, lastSuccessAt: at(day) } : { lastOutcome, failureCode: "copy_failed" }) },
    });
    const read = async () => (await readReport(admin)).report?.status;
    const FAILED: DrillStatus = { ...PASSED, lastOutcome: "failed", failureCode: "download_failed" };

    // The run of the 11th failed and could not write its file, so the drills fold into the 10th's.
    const newer = { ...run(11, "failed"), drills: { OLD: FAILED } };
    expect(await post(app, asRun(newer))).toMatch(/^HTTP\/1\.1 204 /);
    expect(await post(app, asDrill("NAS", { ...run(10, "ok"), drills: { NAS: PASSED, OLD: PASSED } }))).toMatch(/^HTTP\/1\.1 204 /);
    expect(await read()).toEqual({ ...newer, drills: { OLD: FAILED, NAS: PASSED } });
    // The same run's own drill only adds to it.
    expect(await post(app, asDrill("NAS", { ...run(11, "failed"), drills: { NAS: FAILED } }))).toMatch(/^HTTP\/1\.1 204 /);
    expect(await read()).toEqual({ ...newer, drills: { OLD: FAILED, NAS: FAILED } });

    // The post of the 12th's run was lost, and the drill brings it.
    const later = { ...run(12, "failed"), drills: { NAS: PASSED } };
    expect(await post(app, asDrill("NAS", later))).toMatch(/^HTTP\/1\.1 204 /);
    expect(await read()).toEqual(later);

    // A run after the clock was set back replaces a report from "later". A drill on that later file does not bring it back.
    const ahead: BackupStatus = { ...run(12, "ok"), updatedAt: "2099-01-01T03:00:10.000Z" };
    expect(await post(app, asRun(ahead))).toMatch(/^HTTP\/1\.1 204 /);
    expect(await post(app, asRun(run(12, "failed")))).toMatch(/^HTTP\/1\.1 204 /);
    expect(await read()).toEqual(run(12, "failed"));
    expect(await post(app, asDrill("NAS", { ...ahead, drills: { NAS: PASSED } }))).toMatch(/^HTTP\/1\.1 204 /);
    expect(await read()).toEqual({ ...run(12, "failed"), drills: { NAS: PASSED } });
  });

  it("shows a failed run after a drill that knows only the run before it, through the host's own code", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "confab-backup-status-"));
    const backupDir = path.join(dir, "backups");
    const tokenFile = path.join(dir, "token");
    const logs: string[] = [];
    const log = (line: string) => void logs.push(line);
    const logger = { info: log, warn: log, error: log };
    await mkdir(backupDir);
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    // The posting container's program, run here in place of the container.
    const send = (facts: { status: BackupStatus; drill?: string }) =>
      postBackupStatus({
        ...facts,
        env: { CONFAB_BACKUP_STATUS_TOKEN_FILE: tokenFile },
        project: () => ({ rendered: {}, projectName: "confab" }),
        image: "none",
        signal: null,
        logger,
        ensureImage: async () => true,
        spawnProcess: () => spawn(process.execPath, ["--no-warnings", STATUS_POST_SCRIPT, app.url(PATH), tokenFile]),
        removeContainerNamed: () => {},
      });
    const run = (local: RunFacts["local"]) =>
      withBackupLock({ backupDir, purpose: "test", logger }, ({ lock }) => {
        const facts: RunFacts = { configuredIds: ["NAS"], local, attempts: [] };
        return reportRun({ lock, backupDir, logger, unrecorded: () => facts, post: (status) => send({ status }) }, async ({ record }) => record(facts));
      });
    const drill = () =>
      withBackupLock({ backupDir, purpose: "test", logger }, ({ lock }) =>
        settleDrill({ lock, value: { ok: true, value: "nightly-2026-12-20" }, backupDir, id: "NAS", logger, post: send }),
      );
    try {
      await run({ outcome: "ok", snapshotId: "nightly-2026-12-20", bytes: 1, durationMs: 1, mode: "online", outageMs: 0 });
      expect((await readReport(admin)).report?.status.local.lastOutcome).toBe("ok");

      // The next run fails and cannot write its file, and then the disk has room again.
      const held = await readFile(path.join(backupDir, "status.json"), "utf8");
      await run({ outcome: "failed", failureCode: "copy_failed", durationMs: 1 });
      await writeFile(path.join(backupDir, "status.json"), held);
      const failure = (await readReport(admin)).report!.status;
      expect(failure.local).toMatchObject({ lastOutcome: "failed", failureCode: "copy_failed" });

      await drill();
      const after = (await readReport(admin)).report!.status;
      expect(after).toEqual({ ...failure, drills: { NAS: expect.objectContaining({ lastOutcome: "ok" }) } });
      expect(logs.filter((line) => line.includes("was posted to the Workspace"))).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes neither the token nor the posted record to its logs", () => {
    expect(app.logs.combined.text).not.toContain(TOKEN);
    expect(app.logs.combined.text).not.toContain("repository_locked");
  });
});

describe("backup status route settings", () => {
  async function withApp(env: Record<string, string>, fn: (app: RunningApp) => Promise<void>): Promise<void> {
    const app = await startApp({ env });
    try {
      await fn(app);
    } finally {
      await app.stop();
    }
  }

  it("does not exist without the setting, and with one that is not a SHA-256", async () => {
    for (const env of [{}, { BACKUP_STATUS_TOKEN_SHA256: "" }, { BACKUP_STATUS_TOKEN_SHA256: TOKEN }]) {
      await withApp(env as Record<string, string>, async (app) => {
        await expectUnknownRoute(app, { headers: authorized(), body: asRun(STATUS) }, JSON.stringify(env));
      });
    }
  });

  it("shows no stored report while the setting is unset, and shows it again when it is back", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-backup-status-"));
    const on = { BACKUP_STATUS_TOKEN_SHA256: TOKEN_SHA256 };
    let app = await startApp({ dataDir, env: on });
    try {
      const { port } = app;
      const { client } = await completeFirstRunSetup(app);
      expect(await post(app, asRun(STATUS))).toMatch(/^HTTP\/1\.1 204 /);
      for (const [env, status] of [[{}, null], [on, STATUS]] as const) {
        await app.stop();
        app = await startApp({ dataDir, port, env });
        expect((await readReport(client)).report?.status ?? null).toEqual(status);
      }
    } finally {
      await app.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("counts only posts with the token, and past the window answers as an unknown route does", async () => {
    await withApp({ BACKUP_STATUS_TOKEN_SHA256: TOKEN_SHA256, BACKUP_STATUS_RATE_LIMIT_MAX: "2" }, async (app) => {
      const body = asRun(STATUS);
      // A caller without the token cannot use up the reporter's allowance.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await rawResponse(app, PATH, { headers: { Authorization: "Bearer wrong-token-wrong-token-wrong-token" }, body });
        await rawResponse(app, PATH, { headers: authorized({ "X-Confab-Client-Ip": "203.0.113.7" }), body });
      }
      expect(await post(app, body)).toMatch(/^HTTP\/1\.1 204 /);
      expect(await post(app, body)).toMatch(/^HTTP\/1\.1 204 /);
      await expectUnknownRoute(app, { headers: authorized(), body }, "throttled");
    });
  });
});
