import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  attachmentBytes,
  completeFirstRunSetup,
  createChannel,
  downloadAttachment,
  sendMessage,
  startApp,
  uploadPendingAttachment,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type { AuthSessionResponse, MessageListResponse } from "../../src/shared/api";

/**
 * The generated Cap'n Proto launch (test/harness/capnp-launch.ts) is only
 * useful if the app behaves the same under it as under the production launch.
 * These tests are the proof: the same data directory opens under either launch,
 * attachments stream through the bundled R2 worker, and a representative set
 * of routes answers alike.
 */

const ADMIN = {
  workspaceName: "Launch Workspace",
  email: "admin-launch@example.test",
  handle: "admin-launch",
  displayName: "Admin Launch",
  password: "correct-horse-battery",
} as const;

const PRODUCTION: StartAppOptions = {};
const CAPNP: StartAppOptions = { mail: {} };

function launchKind(app: RunningApp): "capnp" | "wrangler" {
  const args = app.process.spawnargs.join(" ");
  if (args.includes("config.capnp")) {
    return "capnp";
  }
  if (args.includes("wrangler.jsonc") && args.includes("--env-file=")) {
    return "wrangler";
  }
  throw new Error(`unrecognized launch: ${args}`);
}

async function conversationMessages(client: HttpClient, conversationId: string): Promise<MessageListResponse> {
  const response = await client.get(`/api/conversations/${encodeURIComponent(conversationId)}/messages`);
  expect(response.status).toBe(200);
  return response.json<MessageListResponse>();
}

describe("generated Cap'n Proto launch is a faithful stand-in", () => {
  it("is selected only by the mail option, and the default stays the production launch", async () => {
    const production = await startApp(PRODUCTION);
    const generated = await startApp(CAPNP);
    try {
      expect(launchKind(production)).toBe("wrangler");
      expect(launchKind(generated)).toBe("capnp");
    } finally {
      await Promise.all([production.stop(), generated.stop()]);
    }
  });

  it("opens a data directory written by either launch, with Workspace state and attachment bytes intact", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-launch-restart-"));
    const first = attachmentBytes(40_000, 3);
    const second = attachmentBytes(30_000, 9);
    try {
      let conversationId = "";
      let firstAttachmentId = "";
      let secondAttachmentId = "";

      // 1. Production launch writes a Workspace, a Channel, and a Message with an Attachment.
      const written = await startApp({ ...PRODUCTION, dataDir });
      try {
        expect(launchKind(written)).toBe("wrangler");
        const setup = await completeFirstRunSetup(written, ADMIN);
        expect(setup.response.status).toBe(201);
        conversationId = (await createChannel(setup.client, { slug: "launch-room" })).channel.id;
        const uploaded = await uploadPendingAttachment(setup.client, {
          filename: "first.bin",
          contentType: "application/octet-stream",
          bytes: first,
        });
        firstAttachmentId = uploaded.attachment.id;
        await sendMessage(setup.client, conversationId, {
          body: "written by the production launch",
          attachmentIds: [firstAttachmentId],
        });
      } finally {
        await written.stop();
      }

      // 2. The generated launch restarts on that data directory, reads it, and writes more.
      const generated = await startApp({ ...CAPNP, dataDir });
      try {
        expect(launchKind(generated)).toBe("capnp");
        const client = generated.client();
        const login = await client.post("/api/auth/login", {
          json: { email: ADMIN.email, password: ADMIN.password },
        });
        expect(login.status).toBe(200);
        expect(login.json<AuthSessionResponse>().workspace.name).toBe(ADMIN.workspaceName);
        const listed = await conversationMessages(client, conversationId);
        expect(listed.messages.map((message) => message.body)).toEqual(["written by the production launch"]);
        const download = await downloadAttachment(client, firstAttachmentId);
        expect(download.status).toBe(200);
        expect(Array.from(download.body)).toEqual(Array.from(first));

        const uploaded = await uploadPendingAttachment(client, {
          filename: "second.bin",
          contentType: "application/octet-stream",
          bytes: second,
        });
        secondAttachmentId = uploaded.attachment.id;
        await sendMessage(client, conversationId, {
          body: "written by the generated launch",
          attachmentIds: [secondAttachmentId],
        });
      } finally {
        await generated.stop();
      }

      // 3. The production launch opens what the generated launch wrote.
      const reread = await startApp({ ...PRODUCTION, dataDir });
      try {
        const client = reread.client();
        expect(
          (await client.post("/api/auth/login", { json: { email: ADMIN.email, password: ADMIN.password } })).status,
        ).toBe(200);
        const listed = await conversationMessages(client, conversationId);
        expect(listed.messages.map((message) => message.body).sort()).toEqual([
          "written by the generated launch",
          "written by the production launch",
        ]);
        const secondDownload = await downloadAttachment(client, secondAttachmentId);
        expect(Array.from(secondDownload.body)).toEqual(Array.from(second));
        const firstDownload = await downloadAttachment(client, firstAttachmentId);
        expect(Array.from(firstDownload.body)).toEqual(Array.from(first));
      } finally {
        await reread.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 90_000);

  describe("route parity", () => {
    interface Observation {
      status: number;
      headers: Record<string, string>;
      body: string;
    }

    const VARIABLE_HEADERS = new Set(["date", "etag", "last-modified", "set-cookie", "x-request-id", "cf-ray"]);

    function observe(app: RunningApp, response: HttpResponse): Observation {
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        if (!VARIABLE_HEADERS.has(name.toLowerCase())) {
          headers[name.toLowerCase()] = value.split(`127.0.0.1:${String(app.port)}`).join("<host>");
        }
      });
      return {
        status: response.status,
        headers,
        // Normalize the random port, then ids and timestamps that differ per run.
        body: response.bodyText
          .split(`127.0.0.1:${String(app.port)}`)
          .join("<host>")
          .replace(/"(id|userId|createdAt|updatedAt|expiresAt|lastSeenAt|joinedAt|inviteUrl)":\s*"[^"]*"/g, '"$1":"<v>"')
          .replace(/(usr|ses|ch|msg|att|inv|cnv)_[A-Za-z0-9_-]{8,}/g, "$1_<id>"),
      };
    }

    async function runRoutes(app: RunningApp): Promise<Record<string, Observation>> {
      const out: Record<string, Observation> = {};
      const anonymous = app.client();
      const record = async (name: string, request: () => Promise<HttpResponse>): Promise<void> => {
        out[name] = observe(app, await request());
      };
      await record("GET /api/health", () => anonymous.get("/api/health"));
      await record("GET /", () => anonymous.get("/"));
      await record("HEAD /", () => anonymous.head("/"));
      await record("GET /login (SPA)", () => anonymous.get("/login"));
      await record("GET /no/such/page (SPA fallback)", () => anonymous.get("/no/such/page"));
      await record("GET /api/nope", () => anonymous.get("/api/nope"));
      await record("GET /api/auth/me anonymous", () => anonymous.get("/api/auth/me"));
      await record("POST /api/auth/login bad body", () =>
        anonymous.post("/api/auth/login", { body: "not json", headers: { "content-type": "application/json" } }),
      );
      await record("POST /api/auth/login bad credentials", () =>
        anonymous.post("/api/auth/login", { json: { email: "nobody@example.test", password: "wrong-password-12" } }),
      );
      await record("GET /ws without upgrade", () => anonymous.get("/ws"));
      await record("POST /api/health (405)", () => anonymous.post("/api/health"));
      const index = await anonymous.get("/");
      const asset = /(?:src|href)="(\/assets\/[^"]+)"/.exec(index.bodyText)?.[1];
      if (asset === undefined) {
        throw new Error("no hashed asset in index.html");
      }
      await record("GET hashed asset", () => anonymous.get(asset));

      const setup = await completeFirstRunSetup(app, ADMIN);
      await record("setup response", async () => setup.response);
      const admin = setup.client;
      await record("GET /api/auth/me", () => admin.get("/api/auth/me"));
      const room = await createChannel(admin, { slug: "parity-room" });
      await record("GET /api/channels", () => admin.get("/api/channels"));
      const uploaded = await uploadPendingAttachment(admin, {
        filename: "parity.bin",
        contentType: "application/octet-stream",
        bytes: attachmentBytes(2_000, 1),
      });
      await record("upload response", async () => uploaded.response);
      await sendMessage(admin, room.channel.id, { body: "parity", attachmentIds: [uploaded.attachment.id] });
      await record("GET attachment", () => downloadAttachment(admin, uploaded.attachment.id));
      await record("GET /api/admin/invites", () => admin.get("/api/admin/invites"));
      await record("POST /api/admin/invites", () => admin.post("/api/admin/invites", { json: { email: "p@example.test" } }));
      return out;
    }

    it("answers a representative set of routes alike (status, headers, body shape)", async () => {
      const production = await startApp(PRODUCTION);
      const generated = await startApp(CAPNP);
      try {
        const [fromProduction, fromGenerated] = [await runRoutes(production), await runRoutes(generated)];
        expect(Object.keys(fromGenerated)).toEqual(Object.keys(fromProduction));
        for (const name of Object.keys(fromProduction)) {
          expect(fromGenerated[name], name).toEqual(fromProduction[name]);
        }
        // The set must be non-trivial: it covers static assets, API errors, auth, and attachments.
        expect(Object.keys(fromProduction).length).toBeGreaterThanOrEqual(19);
      } finally {
        await Promise.all([production.stop(), generated.stop()]);
      }
    }, 90_000);
  });
});
