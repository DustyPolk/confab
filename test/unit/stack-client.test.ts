import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AVATAR_CACHE_CONTROL,
  SANDBOX_CONTENT_SECURITY_POLICY,
  StackClient,
  StackResponse,
  assertAvatarDownloadResponse,
  extractInviteToken,
  extractSetupTokenFromLogs,
  makeAvatarPng,
  waitForSetupToken,
} from "../../scripts/lib/stack-client.mjs";

const activeServers: Array<http.Server | https.Server> = [];
const tempDirs: string[] = [];

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; port: number; server: http.Server }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    server,
  };
}

function generateLocalhostTlsPair(): { key: string; cert: string } {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "team-chat-stack-client-tls-"));
  tempDirs.push(dir);
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  const result = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`openssl cert generation failed: ${result.stderr}`);
  }
  return {
    key: fs.readFileSync(keyPath, "utf8"),
    cert: fs.readFileSync(certPath, "utf8"),
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("StackClient transport, cookies, and same-origin CSRF headers", () => {
  it("stores Set-Cookie values, sends Cookie on subsequent requests, clears cookies on Max-Age=0, and isolates forked jars", async () => {
    const seenRequests: Array<{
      method: string | undefined;
      url: string | undefined;
      cookie: string | undefined;
      origin: string | undefined;
      host: string | undefined;
    }> = [];

    const { url } = await startHttpServer((req, res) => {
      seenRequests.push({
        method: req.method,
        url: req.url,
        cookie: req.headers.cookie,
        origin: req.headers.origin,
        host: req.headers.host,
      });
      if (req.url === "/login") {
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": [
            "team_chat_session=sess_abc123; Path=/; HttpOnly; SameSite=Lax",
            "theme=dark; Path=/",
          ],
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/logout") {
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "team_chat_session=; Path=/; Max-Age=0",
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ echo: req.url }));
    });

    const client = new StackClient({ baseUrl: url });
    const login = await client.post("/login", { json: { email: "a@example.test" } });
    expect(login.status).toBe(200);
    expect(login.ok).toBe(true);
    expect(login.json()).toEqual({ ok: true });
    expect(client.hasCookie("team_chat_session")).toBe(true);
    expect(client.getCookie("team_chat_session")).toBe("sess_abc123");
    expect(client.cookieHeader()).toBe("team_chat_session=sess_abc123; theme=dark");

    // GET omits Origin and sends stored Cookie header.
    await client.get("/me");
    expect(seenRequests[0]?.origin).toBe(url);
    expect(seenRequests[1]?.origin).toBeUndefined();
    expect(seenRequests[1]?.cookie).toBe("team_chat_session=sess_abc123; theme=dark");

    // Forked client shares target config without inheriting cookies.
    const anon = client.fork();
    expect(anon.hasCookie("team_chat_session")).toBe(false);
    await anon.get("/public");
    expect(seenRequests[2]?.cookie).toBeUndefined();

    // Explicit Cookie override does not overwrite or leak the client's jar.
    await client.get("/canary", { headers: { Cookie: "session=canary" } });
    expect(seenRequests[3]?.cookie).toBe("session=canary");
    expect(client.getCookie("team_chat_session")).toBe("sess_abc123");

    // Max-Age=0 deletes the session cookie while keeping other cookies.
    await client.post("/logout");
    expect(client.hasCookie("team_chat_session")).toBe(false);
    expect(client.hasCookie("theme")).toBe(true);
    await client.get("/after-logout");
    expect(seenRequests[5]?.cookie).toBe("theme=dark");
  });

  it("supports custom connectHost, Host header, Origin override, and binary bodies", async () => {
    let seenHost: string | undefined;
    let seenOrigin: string | undefined;
    let seenContentType: string | undefined;
    let seenBytes = Buffer.alloc(0);

    const { port } = await startHttpServer((req, res) => {
      seenHost = req.headers.host;
      seenOrigin = req.headers.origin;
      seenContentType = req.headers["content-type"];
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seenBytes = Buffer.concat(chunks);
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(seenBytes);
      });
    });

    const client = new StackClient({
      baseUrl: "http://chat.example.test",
      connectHost: "127.0.0.1",
      connectPort: port,
    });

    const payload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);
    const res = await client.put("/binary", {
      body: payload,
      headers: {
        "Content-Type": "application/octet-stream",
        Origin: "https://override.example",
      },
    });

    expect(res.status).toBe(200);
    expect(res.rawBody.equals(payload)).toBe(true);
    expect(seenHost).toBe("chat.example.test");
    expect(seenOrigin).toBe("https://override.example");
    expect(seenContentType).toBe("application/octet-stream");
    expect(seenBytes.equals(payload)).toBe(true);
  });
});

describe("setup-token, invite-token, PNG Avatar, and Avatar download helpers", () => {
  const SAMPLE_SETUP_TOKEN = `setup_${"A".repeat(43)}`;

  it("extracts setup tokens from JSON log lines and raw logs, and polls until available", async () => {
    const jsonLog = [
      "Listening on 0.0.0.0:8787",
      JSON.stringify({ level: "info", event: "request", path: "/api/health", status: 200 }),
      JSON.stringify({
        level: "info",
        event: "setup",
        msg: "first-run setup required",
        setupToken: SAMPLE_SETUP_TOKEN,
      }),
    ].join("\n");

    expect(extractSetupTokenFromLogs(jsonLog)).toBe(SAMPLE_SETUP_TOKEN);
    expect(extractSetupTokenFromLogs("no token here")).toBeNull();
    expect(extractSetupTokenFromLogs(`noise {"setupToken":"${SAMPLE_SETUP_TOKEN}"} trailing`)).toBe(
      SAMPLE_SETUP_TOKEN,
    );

    let attempts = 0;
    const found = await waitForSetupToken(
      () => {
        attempts += 1;
        if (attempts < 3) {
          return { stdout: "starting...", stderr: "" };
        }
        return { stdout: jsonLog, stderr: "" };
      },
      { timeoutMs: 2_000, intervalMs: 10 },
    );
    expect(found).toBe(SAMPLE_SETUP_TOKEN);
    expect(attempts).toBe(3);
  });

  it("extracts raw invite tokens strictly from URL fragments and rejects query strings", () => {
    const token = `inv_${"b".repeat(32)}`;
    expect(extractInviteToken(`https://localhost/invite#${token}`)).toBe(token);
    expect(() => extractInviteToken(`https://localhost/invite?token=${token}#${token}`)).toThrow(
      /query string/i,
    );
    expect(() => extractInviteToken("https://localhost/invite#not-an-invite")).toThrow(
      /fragment/i,
    );
  });

  it("generates deterministic valid PNG Avatar fixtures with PNG signature and IHDR dimensions", () => {
    const paletteA = { top: [91, 33, 182], bottom: [29, 155, 209], accent: [248, 250, 252] } as const;
    const paletteB = { top: [190, 18, 60], bottom: [234, 88, 12], accent: [255, 247, 237] } as const;

    const pngA1 = makeAvatarPng(paletteA, 64);
    const pngA2 = makeAvatarPng(paletteA, 64);
    const pngB = makeAvatarPng(paletteB, 64);

    // Valid PNG magic header + IHDR width/height = 64x64 + IEND trailer
    expect(pngA1.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(pngA1.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(pngA1.readUInt32BE(16)).toBe(64);
    expect(pngA1.readUInt32BE(20)).toBe(64);
    expect(pngA1.equals(pngA2)).toBe(true);
    expect(pngA1.equals(pngB)).toBe(false);
  });

  it("validates Avatar download status, bytes, and required security/caching headers", () => {
    const bytes = makeAvatarPng(undefined, 32);
    const validResponse = new StackResponse({
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": AVATAR_CACHE_CONTROL,
        "x-content-type-options": "nosniff",
        "content-security-policy": SANDBOX_CONTENT_SECURITY_POLICY,
        "content-disposition": "inline",
      },
      rawBody: bytes,
      text: bytes.toString("utf8"),
    });

    expect(assertAvatarDownloadResponse(validResponse, bytes)).toBe(validResponse);

    const wrongCache = new StackResponse({
      status: 200,
      headers: {
        ...validResponse.headers,
        "cache-control": "private, no-store",
      },
      rawBody: bytes,
      text: "",
    });
    expect(() => assertAvatarDownloadResponse(wrongCache, bytes)).toThrow(/Cache-Control/i);

    const wrongCsp = new StackResponse({
      status: 200,
      headers: {
        ...validResponse.headers,
        "content-security-policy": "default-src 'self'",
      },
      rawBody: bytes,
      text: "",
    });
    expect(() => assertAvatarDownloadResponse(wrongCsp, bytes)).toThrow(/Content-Security-Policy/i);

    const wrongBytes = new StackResponse({
      status: 200,
      headers: validResponse.headers,
      rawBody: Buffer.from("different"),
      text: "different",
    });
    expect(() => assertAvatarDownloadResponse(wrongBytes, bytes)).toThrow(/bytes/i);
  });
});

describe("StackClient TLS/SNI support and high-level Workspace flows", () => {
  it("verifies custom CA + SNI servername over HTTPS when connectHost differs from baseUrl host", async () => {
    const { key, cert } = generateLocalhostTlsPair();
    let seenHost: string | undefined;
    const server = https.createServer({ key, cert }, (req, res) => {
      seenHost = req.headers.host;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    });
    activeServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    const client = new StackClient({
      baseUrl: "https://localhost",
      connectHost: "127.0.0.1",
      connectPort: port,
      ca: cert,
      servername: "localhost",
    });

    const health = await client.get("/api/health");
    expect(health.status).toBe(200);
    expect(health.tls?.authorized).toBe(true);
    expect(health.tls?.protocol).toMatch(/^TLSv1\./);
    expect(seenHost).toBe("localhost");
  });

  it("drives high-level Workspace flows (setup, invite/accept, channels, messages, replies, attachments, avatars)", async () => {
    const recorded: Array<{ method: string; url: string; bodyText: string; headers: http.IncomingHttpHeaders }> = [];
    const avatarPng = makeAvatarPng(undefined, 32);
    const attachmentBytes = Buffer.from("hello-attachment-bytes");

    const { url } = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          bodyText: raw.toString("utf8"),
          headers: req.headers,
        });
        const route = `${req.method} ${req.url}`;

        if (route === "POST /api/setup") {
          res.writeHead(201, {
            "content-type": "application/json",
            "set-cookie": "team_chat_session=admin_sess; Path=/; HttpOnly",
          });
          res.end(
            JSON.stringify({
              user: { id: "usr_admin", handle: "admin", avatar: { imageUrl: null } },
              membership: { role: "admin" },
              workspace: { name: "Test WS" },
              generalChannel: { id: "chn_gen", slug: "general", isGeneral: true },
            }),
          );
          return;
        }
        if (route === "POST /api/admin/invites") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ inviteUrl: "http://127.0.0.1/invite#inv_testtoken1234567890" }));
          return;
        }
        if (route === "POST /api/invites/accept") {
          res.writeHead(201, {
            "content-type": "application/json",
            "set-cookie": "team_chat_session=bob_sess; Path=/; HttpOnly",
          });
          res.end(
            JSON.stringify({
              user: { id: "usr_bob", handle: "bob", avatar: { imageUrl: null } },
              membership: { role: "member" },
              workspace: { name: "Test WS" },
              generalChannel: { id: "chn_gen", slug: "general", isGeneral: true },
            }),
          );
          return;
        }
        if (route === "POST /api/channels") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ channel: { id: "chn_eng", slug: "engineering", visibility: "public" } }));
          return;
        }
        if (route === "POST /api/attachments") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              attachment: { id: "att_1", filename: "test file.bin", byteSize: raw.length },
              expiresAt: "2026-12-18T00:00:00Z",
            }),
          );
          return;
        }
        if (route === "POST /api/conversations/chn_eng/messages") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: { id: "msg_1", sequence: 1, body: "hello" } }));
          return;
        }
        if (route === "POST /api/conversations/chn_eng/threads/msg_1/replies") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: { id: "msg_2", rootMessageId: "msg_1", body: "reply" } }));
          return;
        }
        if (route === "PUT /api/auth/me/avatar") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              user: { id: "usr_admin", handle: "admin", avatar: { imageUrl: "/api/avatars/avt_1" } },
            }),
          );
          return;
        }
        if (route === "GET /api/avatars/avt_1") {
          if (!req.headers.cookie?.includes("team_chat_session=")) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: "unauthenticated" } }));
            return;
          }
          res.writeHead(200, {
            "content-type": "image/png",
            "cache-control": AVATAR_CACHE_CONTROL,
            "x-content-type-options": "nosniff",
            "content-security-policy": SANDBOX_CONTENT_SECURITY_POLICY,
            "content-disposition": "inline",
          });
          res.end(avatarPng);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const admin = new StackClient(url);
    const setupSession = await admin.setupWorkspace({
      setupToken: `setup_${"Z".repeat(43)}`,
      workspaceName: "Test WS",
      email: "admin@example.test",
      handle: "admin",
      displayName: "Admin",
      password: "admin-password-123",
    });
    expect(setupSession.user.id).toBe("usr_admin");
    expect(admin.getCookie("team_chat_session")).toBe("admin_sess");

    const { client: bob, session: bobSession, invite } = await admin.inviteAndAccept({
      email: "bob@example.test",
      handle: "bob",
      displayName: "Bob",
      password: "bob-password-123",
    });
    expect(invite.token).toBe("inv_testtoken1234567890");
    expect(bobSession.user.id).toBe("usr_bob");
    expect(bob.getCookie("team_chat_session")).toBe("bob_sess");

    const channel = await admin.createChannel({ slug: "engineering", visibility: "public" });
    expect(channel.id).toBe("chn_eng");

    const upload = await admin.uploadAttachment({
      bytes: attachmentBytes,
      filename: "test file.bin",
      contentType: "application/octet-stream",
    });
    expect(upload.attachment.id).toBe("att_1");
    const uploadReq = recorded.find((r) => r.url === "/api/attachments");
    expect(uploadReq?.headers["x-team-chat-filename"]).toBe("test%20file.bin");

    const msg = await admin.sendMessage(channel.id, {
      body: "hello",
      clientMessageId: "cid-1",
      attachmentIds: [upload.attachment.id],
    });
    expect(msg.id).toBe("msg_1");

    const reply = await admin.sendReply(channel.id, msg.id, {
      body: "reply",
      clientMessageId: "cid-2",
    });
    expect(reply.rootMessageId).toBe("msg_1");

    const updated = await admin.uploadAvatar(avatarPng);
    expect(updated.user.avatar.imageUrl).toBe("/api/avatars/avt_1");

    const authedDownload = await bob.downloadAvatar(updated.user.avatar.imageUrl);
    assertAvatarDownloadResponse(authedDownload, avatarPng);

    const anonDownload = await admin.fork().downloadAvatar(updated.user.avatar.imageUrl);
    expect(anonDownload.status).toBe(401);
  });

  it("drives v0.2 Workspace flows (search, anchored messages, Channel topics, Pins, Notification preferences, and message deletion)", async () => {
    const recorded: Array<{ method: string; url: string; bodyText: string; headers: http.IncomingHttpHeaders }> = [];

    const { url } = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          bodyText: raw.toString("utf8"),
          headers: req.headers,
        });
        const route = `${req.method} ${req.url}`;

        if (route === "GET /api/search?q=release+notes+in%3A%23general&limit=10&before=cur_1") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              query: "release notes in:#general",
              results: [{ messageId: "msg_1", message: { id: "msg_1", body: "release notes" } }],
              nextCursor: null,
            }),
          );
          return;
        }
        if (route === "GET /api/search?q=canary") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ query: "canary", results: [], nextCursor: null }));
          return;
        }
        if (route === "GET /api/conversations/chn_gen/messages?limit=25&around=42") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              messages: [{ id: "msg_42", sequence: 42 }],
              nextCursor: "30",
              hasOlder: true,
              hasNewer: true,
              nextBeforeCursor: "30",
              nextAfterCursor: "54",
              latestSequence: 100,
            }),
          );
          return;
        }
        if (route === "PATCH /api/channels/chn_gen/topic") {
          const parsed = JSON.parse(raw.toString("utf8")) as { topic: string | null };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              channel: {
                id: "chn_gen",
                slug: "general",
                visibility: "public",
                isGeneral: true,
                joined: true,
                topic: parsed.topic,
              },
            }),
          );
          return;
        }
        if (route === "POST /api/conversations/chn_gen/pins") {
          const parsed = JSON.parse(raw.toString("utf8")) as { messageId: string };
          const status = parsed.messageId === "msg_existing" ? 200 : 201;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              pin: {
                message: { id: parsed.messageId, body: "Pinned body" },
                pinnedBy: { id: "usr_admin", handle: "admin", displayName: "Admin" },
                pinnedAt: "2026-12-18T00:00:00.000Z",
                rootSequence: null,
              },
              pinCount: 1,
            }),
          );
          return;
        }
        if (route === "GET /api/conversations/chn_gen/pins") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              pins: [
                {
                  message: { id: "msg_1", body: "Pinned body" },
                  pinnedBy: { id: "usr_admin", handle: "admin", displayName: "Admin" },
                  pinnedAt: "2026-12-18T00:00:00.000Z",
                  rootSequence: null,
                },
              ],
            }),
          );
          return;
        }
        if (route === "DELETE /api/conversations/chn_gen/pins/msg_1") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ removed: true, messageId: "msg_1", pinCount: 0 }));
          return;
        }
        if (route === "PUT /api/conversations/chn_gen/notifications") {
          const parsed = JSON.parse(raw.toString("utf8")) as { level: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ conversationId: "chn_gen", level: parsed.level }));
          return;
        }
        if (route === "DELETE /api/messages/msg_del") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: { id: "msg_del", body: "", deletedAt: "2026-12-18T00:00:01.000Z" },
              rootThread: null,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const client = new StackClient(url);

    const searchResult = await client.searchMessages("release notes in:#general", {
      limit: 10,
      before: "cur_1",
    });
    expect(searchResult.results).toHaveLength(1);
    expect(searchResult.results[0].messageId).toBe("msg_1");

    const objectSearch = await client.searchMessages({ q: "canary" });
    expect(objectSearch.results).toEqual([]);

    const anchored = await client.listMessages("chn_gen", { limit: 25, around: 42 });
    expect(anchored.hasOlder).toBe(true);
    expect(anchored.hasNewer).toBe(true);
    expect(anchored.messages[0].sequence).toBe(42);

    const updatedTopic = await client.updateChannelTopic("chn_gen", "Daily engineering standup");
    expect(updatedTopic.topic).toBe("Daily engineering standup");
    const clearedTopic = await client.updateChannelTopic("chn_gen", null);
    expect(clearedTopic.topic).toBeNull();

    const pinned = await client.pinMessage("chn_gen", "msg_1", { expectedStatus: 201 });
    expect(pinned.pin.message.id).toBe("msg_1");
    expect(pinned.pinCount).toBe(1);

    const idempotentPin = await client.pinMessage("chn_gen", "msg_existing");
    expect(idempotentPin.pin.message.id).toBe("msg_existing");

    const pins = await client.listPins("chn_gen");
    expect(pins).toHaveLength(1);
    expect(pins[0].message.id).toBe("msg_1");

    const unpinned = await client.unpinMessage("chn_gen", "msg_1");
    expect(unpinned.removed).toBe(true);
    expect(unpinned.pinCount).toBe(0);

    const notif = await client.setNotificationPreference("chn_gen", "muted");
    expect(notif).toEqual({ conversationId: "chn_gen", level: "muted" });

    const deleted = await client.deleteMessage("msg_del");
    expect(deleted.message.deletedAt).toBe("2026-12-18T00:00:01.000Z");

    // Mutating helpers must attach the same-origin CSRF Origin header.
    const topicReq = recorded.find((r) => r.method === "PATCH" && r.url === "/api/channels/chn_gen/topic");
    expect(topicReq?.headers.origin).toBe(url);
    const notifReq = recorded.find((r) => r.method === "PUT" && r.url === "/api/conversations/chn_gen/notifications");
    expect(notifReq?.headers.origin).toBe(url);
  });
});
