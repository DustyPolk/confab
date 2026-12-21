import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { BackupStatusResponse } from "../../src/shared/api";
import { STATUS_MAX_BYTES, type BackupStatus } from "../../src/shared/backup-status";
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
    expect(await post(app, JSON.stringify(STATUS, null, 2))).toMatch(/^HTTP\/1\.1 204 /);
    const first = await readReport(admin);
    expect(first.report?.status).toEqual(STATUS);
    expect(Date.parse(first.report!.receivedAt)).toBeLessThanOrEqual(Date.parse(first.now));

    const next: BackupStatus = { ...STATUS, run: { problems: ["settings_invalid"] } };
    expect(await post(app, JSON.stringify(next))).toMatch(/^HTTP\/1\.1 204 /);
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
    const body = JSON.stringify(STATUS);
    for (const authorization of [undefined, "", "Bearer", "Bearer wrong-token-wrong-token-wrong-token", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `bearer ${TOKEN}`, TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN_SHA256}`]) {
      await expectUnknownRoute(app, { headers: authorization === undefined ? {} : { Authorization: authorization }, body }, String(authorization));
    }
  });

  it("answers a request that came through the proxy as an unknown route does", async () => {
    for (const value of ["203.0.113.7", ""]) {
      await expectUnknownRoute(app, { headers: authorized({ "X-Confab-Client-Ip": value }), body: JSON.stringify(STATUS) }, `client ip ${value}`);
    }
  });

  it("answers any other method as an unknown route does, without the route table's 405 or Origin check", async () => {
    const before = (await readReport(admin)).report;
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      // With the token and a status that a POST would store.
      await expectUnknownRoute(app, { method, headers: authorized(), body: JSON.stringify(STATUS) }, method);
    }
    expect((await readReport(admin)).report).toEqual(before);
    await expectUnknownRoute(app, { headers: { Origin: "https://attacker.example" }, body: "{}" }, "foreign origin, no token");
  });

  it("accepts a body of exactly the limit and answers a longer one as an unknown route does", async () => {
    const text = JSON.stringify(STATUS);
    const atLimit = text + " ".repeat(STATUS_MAX_BYTES - Buffer.byteLength(text));
    expect(await post(app, atLimit)).toMatch(/^HTTP\/1\.1 204 /);
    await expectUnknownRoute(app, { headers: authorized(), body: `${atLimit} ` }, "one byte over, declared");
    await expectUnknownRoute(app, { headers: authorized(), body: `${atLimit} `, chunked: true }, "one byte over, chunked");
  });

  it("answers a body that is not exactly a current BackupStatus as an unknown route does, and stores nothing", async () => {
    expect(await post(app, JSON.stringify(STATUS))).toMatch(/^HTTP\/1\.1 204 /);
    const nas = STATUS.destinations.NAS!;
    const { run: _run, ...versionOne } = STATUS;
    const cases: Record<string, string | Buffer> = {
      empty: "",
      "malformed JSON": "{",
      "invalid UTF-8": Buffer.from([0x7b, 0xff, 0x7d]),
      "not an object": "[]",
      null: "null",
      "version 1": JSON.stringify({ ...versionOne, schemaVersion: 1 }),
      "unknown failure code": JSON.stringify({ ...STATUS, destinations: { NAS: { ...nas, failureCode: "made_up" } } }),
      "unknown run problem": JSON.stringify({ ...STATUS, run: { problems: ["made_up"] } }),
      "wrong type": JSON.stringify({ ...STATUS, local: { ...STATUS.local, bytes: "4096" } }),
      "negative count": JSON.stringify({ ...STATUS, local: { ...STATUS.local, durationMs: -1 } }),
      "long snapshot id": JSON.stringify({ ...STATUS, local: { ...STATUS.local, snapshotId: `nightly-2026-12-20${"x".repeat(200)}` } }),
      "free text as snapshot id": JSON.stringify({ ...STATUS, local: { ...STATUS.local, snapshotId: "/var/backups/confab" } }),
      "free text as restic id": JSON.stringify({ ...STATUS, destinations: { NAS: { ...nas, resticSnapshot: "s3:https://host/bucket" } } }),
      "long destination id": JSON.stringify({ ...STATUS, destinations: { ["A".repeat(17)]: nas } }),
      "extra field": JSON.stringify({ ...STATUS, message: "upload to s3:https://host/bucket failed" }),
      "extra destination field": JSON.stringify({ ...STATUS, destinations: { NAS: { ...nas, repository: "/mnt/nas" } } }),
    };
    for (const [label, body] of Object.entries(cases)) {
      await expectUnknownRoute(app, { headers: authorized(), body }, label);
    }
    expect((await readReport(admin)).report?.status).toEqual(STATUS);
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
        await expectUnknownRoute(app, { headers: authorized(), body: JSON.stringify(STATUS) }, JSON.stringify(env));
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
      expect(await post(app, JSON.stringify(STATUS))).toMatch(/^HTTP\/1\.1 204 /);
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
      const body = JSON.stringify(STATUS);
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
