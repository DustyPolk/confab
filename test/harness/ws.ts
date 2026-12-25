import type { IncomingHttpHeaders, IncomingMessage } from "node:http";

import WebSocket, { type ClientOptions } from "ws";

import type { CookieJar } from "./http";

/**
 * How long to wait for the TCP connection to end once a close frame went out.
 * After the app closes a socket, workerd keeps its TCP connection open for
 * another 10 s or more, and `ws` reports "close" only when it ends or this
 * limit passes. The close code and reason come from the app's close frame,
 * which has already arrived by then.
 */
const CLOSE_TIMEOUT_MS = 1_000;

export interface WsConnectOptions {
  jar?: CookieJar;
  headers?: Record<string, string>;
  /** Origin sent on the upgrade request. Defaults to the app base URL. */
  origin?: string | null;
  /** Handshake timeout in milliseconds. Defaults to 5 seconds. */
  timeoutMs?: number;
}

export interface WaitForMessageOptions {
  timeoutMs?: number;
  description?: string;
}

export class WebSocketUpgradeError extends Error {
  readonly url: string;
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;

  constructor(url: string, status: number, headers: Headers, body: string) {
    super(
      `WebSocket upgrade to ${url} was rejected with HTTP ${status}${body.length > 0 ? `: ${body.slice(0, 500)}` : ""}`,
    );
    this.name = "WebSocketUpgradeError";
    this.url = url;
    this.status = status;
    this.headers = headers;
    this.body = body;
  }
}

export function resolveWebSocketUrl(baseUrl: string, path: string): string {
  if (/^wss?:\/\//i.test(path)) {
    return path;
  }
  const url = new URL(path, `${baseUrl.replace(/\/+$/, "")}/`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function headersFromIncoming(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function rawDataToString(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data as Buffer[]).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return String(data);
}

interface MessageWaiter {
  predicate: (message: unknown) => boolean;
  resolve: (message: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  description: string;
  timeoutMs: number;
}

/**
 * A connected WebSocket to the app under test. Messages are parsed as JSON when
 * possible and buffered in `messages`; `waitForMessage` waits for a match
 * without fixed sleeps and also finds messages that arrived before the wait.
 */
export class AppWebSocket {
  readonly url: string;
  readonly upgradeHeaders: Headers;
  readonly messages: unknown[] = [];
  readonly rawMessages: string[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  closeCode: number | undefined;
  closeReason: string | undefined;
  private readonly socket: WebSocket;
  private readonly waiters = new Set<MessageWaiter>();
  private lastError: Error | undefined;

  constructor(url: string, socket: WebSocket, upgradeHeaders: Headers = new Headers()) {
    this.url = url;
    this.socket = socket;
    this.upgradeHeaders = upgradeHeaders;

    this.closed = new Promise((resolve) => {
      socket.on("close", (code, reason) => {
        this.closeCode = code;
        this.closeReason = rawDataToString(reason);
        this.rejectWaiters(
          new Error(
            `WebSocket closed (code ${code}${this.closeReason ? `, reason ${JSON.stringify(this.closeReason)}` : ""}) before a matching message arrived. Received: ${JSON.stringify(this.messages.slice(-5))}`,
          ),
        );
        resolve({ code, reason: this.closeReason });
      });
    });

    socket.on("message", (data, isBinary) => {
      const raw = rawDataToString(data);
      this.rawMessages.push(raw);
      let parsed: unknown = raw;
      if (!isBinary) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      this.messages.push(parsed);
      this.notifyWaiters(parsed);
    });

    socket.on("error", (error) => {
      this.lastError = error instanceof Error ? error : new Error(String(error));
      this.rejectWaiters(
        new Error(`WebSocket error before a matching message arrived: ${this.lastError.message}`),
      );
    });
  }

  private notifyWaiters(message: unknown): void {
    for (const waiter of [...this.waiters]) {
      let matched = false;
      try {
        matched = waiter.predicate(message);
      } catch (error) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      if (matched) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  waitForMessage<T = unknown>(
    predicate: (message: unknown) => boolean = () => true,
    options: WaitForMessageOptions = {},
  ): Promise<T> {
    for (const message of this.messages) {
      if (predicate(message)) {
        return Promise.resolve(message as T);
      }
    }

    const timeoutMs = options.timeoutMs ?? 5_000;
    const description =
      options.description ??
      (this.lastError ? `a message (last error: ${this.lastError.message})` : "a matching WebSocket message");

    return new Promise<T>((resolve, reject) => {
      const waiter: MessageWaiter = {
        predicate,
        resolve: (message) => resolve(message as T),
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for ${description}. Received ${this.messages.length} messages: ${JSON.stringify(this.messages.slice(-5))}`,
            ),
          );
        }, timeoutMs),
        description,
        timeoutMs,
      };
      this.waiters.add(waiter);
    });
  }

  sendRaw(data: string | Buffer): void {
    this.socket.send(data);
  }

  sendJson(data: unknown): void {
    this.socket.send(JSON.stringify(data));
  }

  /** Closes the socket and waits for the close handshake, terminating if it stalls. */
  async close(code = 1000, reason = ""): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) {
      return;
    }
    if (this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.terminate();
      await this.closed;
      return;
    }
    this.socket.close(code, reason);
    const timeout = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.socket.terminate();
        resolve();
      }, 2_000);
      timer.unref();
    });
    await Promise.race([this.closed.then(() => undefined), timeout]);
    await this.closed;
  }

  terminate(): void {
    this.socket.terminate();
  }
}

/**
 * Opens a WebSocket connection to the app. Rejects with WebSocketUpgradeError
 * when the server refuses the upgrade (for example 401, 403, or 426).
 */
export function connectWebSocket(
  baseUrl: string,
  path: string,
  options: WsConnectOptions = {},
): Promise<AppWebSocket> {
  const target = resolveWebSocketUrl(baseUrl, path);
  const timeoutMs = options.timeoutMs ?? 5_000;

  const headerMap = new Map<string, string>();
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headerMap.set(name.toLowerCase(), value);
  }
  if (!headerMap.has("cookie")) {
    const cookie = options.jar?.headerValue();
    if (cookie !== undefined) {
      headerMap.set("cookie", cookie);
    }
  }
  const origin = options.origin === undefined ? baseUrl.replace(/\/+$/, "") : options.origin;
  if (origin !== null && !headerMap.has("origin")) {
    headerMap.set("origin", origin);
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of headerMap) {
    headers[name] = value;
  }

  return new Promise<AppWebSocket>((resolve, reject) => {
    // @types/ws doesn't list `closeTimeout` yet.
    const clientOptions: ClientOptions & { closeTimeout: number } = {
      headers,
      handshakeTimeout: timeoutMs,
      closeTimeout: CLOSE_TIMEOUT_MS,
    };
    const socket = new WebSocket(target, clientOptions);
    let settled = false;
    let upgradeHeaders = new Headers();

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    socket.on("upgrade", (response: IncomingMessage) => {
      upgradeHeaders = headersFromIncoming(response.headers);
    });

    socket.on("open", () => {
      if (settled) {
        socket.terminate();
        return;
      }
      settled = true;
      resolve(new AppWebSocket(target, socket, upgradeHeaders));
    });

    socket.on("unexpected-response", (request, response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const headers = headersFromIncoming(response.headers);
        const error = new WebSocketUpgradeError(target, response.statusCode ?? 0, headers, body);
        socket.terminate();
        request.destroy();
        fail(error);
      });
      response.on("error", (error: Error) => {
        socket.terminate();
        request.destroy();
        fail(error);
      });
    });

    socket.on("error", (error: Error) => {
      fail(error);
      if (!settled) {
        return;
      }
      // Errors after a successful open are surfaced through AppWebSocket.
    });

    socket.on("close", () => {
      // If the server closes before the upgrade completes, fail clearly.
      fail(new Error(`WebSocket connection to ${target} closed before it opened.`));
    });
  });
}
