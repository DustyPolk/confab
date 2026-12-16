import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import {
  connectWebSocket,
  CookieJar,
  HttpClient,
  isCookieExpired,
  parseSetCookie,
} from ".";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

interface TestHttpServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestHttpServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<TestHttpServer> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      handler(request, response, Buffer.concat(chunks).toString("utf8"));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  cleanups.push(close);

  return { baseUrl: `http://127.0.0.1:${port}`, close };
}

async function startTestWebSocketServer(
  onConnection: (socket: import("ws").WebSocket, request: IncomingMessage) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  wss.on("connection", (socket, request) => onConnection(socket, request));

  const { port } = wss.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close(() => resolve());
    });
  cleanups.push(close);

  return { baseUrl: `http://127.0.0.1:${port}`, close };
}

describe("parseSetCookie and CookieJar", () => {
  it("parses attributes from a Set-Cookie header", () => {
    const parsed = parseSetCookie(
      "session=abc123; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000",
    );

    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      name: "session",
      value: "abc123",
      path: "/",
      httpOnly: true,
      secure: false,
      sameSite: "lax",
      maxAge: 2592000,
    });
  });

  it("ignores malformed headers and detects expired cookies", () => {
    expect(parseSetCookie("no-equals-sign")).toBeNull();
    expect(parseSetCookie("=value")).toBeNull();

    const deleted = parseSetCookie("session=; Max-Age=0; Path=/");
    expect(deleted).not.toBeNull();
    expect(isCookieExpired(deleted!)).toBe(true);

    const past = parseSetCookie("session=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    expect(isCookieExpired(past!)).toBe(true);

    const future = parseSetCookie("session=new; Expires=Thu, 01 Jan 2099 00:00:00 GMT");
    expect(isCookieExpired(future!)).toBe(false);
  });

  it("stores, sends, and deletes cookies by name", () => {
    const jar = new CookieJar();
    jar.store(["session=abc; Path=/; HttpOnly", "theme=dark; Path=/"]);
    expect(jar.headerValue()).toBe("session=abc; theme=dark");

    jar.store(["session=; Max-Age=0; Path=/"]);
    expect(jar.has("session")).toBe(false);
    expect(jar.headerValue()).toBe("theme=dark");
  });
});

describe("HttpClient", () => {
  it("persists cookies and sends browser-like headers", async () => {
    const server = await startTestHttpServer((request, response, body) => {
      const echo = {
        method: request.method,
        cookie: request.headers.cookie ?? null,
        origin: request.headers.origin ?? null,
        contentType: request.headers["content-type"] ?? null,
        body,
      };

      if (request.url === "/login") {
        response.setHeader("Set-Cookie", "session=abc123; Path=/; HttpOnly; SameSite=Lax");
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      if (request.url === "/logout") {
        response.setHeader("Set-Cookie", "session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(echo));
    });

    const client = new HttpClient(server.baseUrl);

    const login = await client.post("/login", { json: { email: "a@example.test" } });
    expect(login.status).toBe(200);
    expect(login.json()).toEqual({ ok: true });
    expect(client.jar.get("session")).toBe("abc123");
    expect(login.setCookies).toHaveLength(1);

    const getEcho = await client.get("/echo");
    expect(getEcho.json()).toMatchObject({ method: "GET", cookie: "session=abc123", origin: null });

    const postEcho = await client.post("/echo", { json: { hello: "world" } });
    expect(postEcho.json()).toMatchObject({
      method: "POST",
      cookie: "session=abc123",
      origin: server.baseUrl,
      contentType: "application/json",
      body: JSON.stringify({ hello: "world" }),
    });

    const foreignOrigin = await client.post("/echo", {
      json: {},
      origin: "https://evil.example",
    });
    expect(foreignOrigin.json()).toMatchObject({ origin: "https://evil.example" });

    const noOrigin = await client.post("/echo", { json: {}, origin: null });
    expect(noOrigin.json()).toMatchObject({ origin: null });

    const logout = await client.post("/logout");
    expect(logout.status).toBe(200);
    expect(client.jar.has("session")).toBe(false);

    const afterLogout = await client.get("/echo");
    expect(afterLogout.json()).toMatchObject({ cookie: null });
  });

  it("uses a caller-supplied jar and keeps separate clients isolated", async () => {
    const sharedJar = new CookieJar();
    sharedJar.store(["session=shared; Path=/"]);
    const withSharedJar = new HttpClient("http://127.0.0.1:1", { jar: sharedJar });
    const isolated = new HttpClient("http://127.0.0.1:1");

    expect(withSharedJar.jar).toBe(sharedJar);
    expect(withSharedJar.jar.get("session")).toBe("shared");
    expect(isolated.jar.has("session")).toBe(false);
  });
});

describe("connectWebSocket", () => {
  it("sends cookies, Origin, and paths; buffers and waits for JSON messages", async () => {
    let receivedHeaders: IncomingMessage["headers"] | undefined;
    let receivedUrl: string | undefined;
    const server = await startTestWebSocketServer((socket, request) => {
      receivedHeaders = request.headers;
      receivedUrl = request.url;
      socket.send(JSON.stringify({ type: "hello" }));
      socket.send("not-json");
    });

    const jar = new CookieJar();
    jar.store(["session=ws-token; Path=/"]);
    const socket = await connectWebSocket(server.baseUrl, "/ws?room=general", { jar });
    cleanups.push(async () => socket.terminate());

    const hello = await socket.waitForMessage<{ type: string }>(
      (message) => typeof message === "object" && message !== null && (message as { type?: string }).type === "hello",
    );
    expect(hello).toEqual({ type: "hello" });
    await expect(socket.waitForMessage((message) => message === "not-json")).resolves.toBe("not-json");

    expect(receivedHeaders?.cookie).toBe("session=ws-token");
    expect(receivedHeaders?.origin).toBe(server.baseUrl);
    expect(receivedUrl).toBe("/ws?room=general");
    expect(socket.rawMessages).toContain("not-json");

    await socket.close();
    expect(socket.closeCode).toBe(1000);
  });

  it("allows overriding Origin or using a custom header", async () => {
    let origin: string | undefined;
    const server = await startTestWebSocketServer((_socket, request) => {
      origin = request.headers.origin;
    });

    const socket = await connectWebSocket(server.baseUrl, "/ws", {
      origin: "https://foreign.example",
    });
    cleanups.push(async () => socket.terminate());
    await socket.close();

    expect(origin).toBe("https://foreign.example");
  });

  it("times out bounded when a matching message never arrives", async () => {
    const server = await startTestWebSocketServer(() => {
      // Send nothing.
    });
    const socket = await connectWebSocket(server.baseUrl, "/ws");
    cleanups.push(async () => socket.terminate());

    await expect(socket.waitForMessage(() => false, { timeoutMs: 30 })).rejects.toThrow(
      /Timed out after 30ms/,
    );
  });
});
