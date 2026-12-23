import http, { type IncomingMessage } from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";

import { HttpClient, startApp, type RunningApp } from "../harness";

/**
 * What stands between a browser and the server, so that a test can take the server
 * away from the browser, hold an answer back, or serve another build. Unlike
 * Playwright's routing, it also works for what a service worker asks for.
 */
export interface Gateway {
  /** What `withApp` gives, with the address that the browser uses. Its clients ask the server directly. */
  readonly app: RunningApp;
  /** "down" ends every connection; "bad gateway" is a proxy that runs without its server. */
  state: "up" | "down" | "bad gateway";
  /** Serves the web app as another build: its scripts have other names, and ask for each other by those. */
  newBuild: boolean;
  /** Every request that the browser made, as "GET /api/opening". */
  readonly requests: string[];
  /** Keeps the answers to a path back until the returned function is called. */
  hold(path: string): () => void;
  /** Ends the open connections. */
  disconnect(): void;
}

const NEW_BUILD = ".newbuild.js";

export async function withGateway(fn: (gateway: Gateway) => Promise<void>): Promise<void> {
  let target = 0;
  const sockets = new Set<Socket>();
  const holds = new Map<string, Promise<void>>();
  const server = http.createServer((request, response) => void answer(request, response));

  async function answer(request: IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://gateway");
    gateway.requests.push(`${request.method} ${url.pathname}`);
    if (gateway.state === "down") {
      request.socket.destroy();
      return;
    }
    if (gateway.state === "bad gateway") {
      response.writeHead(502, { "content-type": "text/html" }).end("<h1>Bad gateway</h1>");
      return;
    }
    if (gateway.newBuild) {
      // The page under the same address is another one now.
      delete request.headers["if-none-match"];
    }
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: target,
        method: request.method,
        path: `${url.pathname.replace(NEW_BUILD, ".js")}${url.search}`,
        headers: { ...request.headers, "accept-encoding": "identity" },
        agent: false,
      },
      (incoming) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of incoming) {
            chunks.push(chunk as Buffer);
          }
          await holds.get(url.pathname);
          let body = Buffer.concat(chunks);
          const headers = { ...incoming.headers };
          const isPage = headers["content-type"]?.startsWith("text/html") ?? false;
          if ((isPage && gateway.newBuild) || url.pathname.endsWith(NEW_BUILD)) {
            const names = /((?:assets|\.)\/[\w-]+)\.js\b/g;
            body = Buffer.from(body.toString("utf8").replace(names, `$1${NEW_BUILD}`));
            delete headers.etag;
          }
          delete headers["transfer-encoding"];
          delete headers["content-length"];
          const status = incoming.statusCode ?? 500;
          response.writeHead(status, headers);
          response.end(status === 304 || status === 204 ? undefined : body);
        })().catch(() => response.destroy());
      },
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  }

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    gateway.requests.push(`GET ${request.url?.split("?")[0]}`);
    if (gateway.state !== "up") {
      socket.destroy();
      return;
    }
    const upstream = net.connect(target, "127.0.0.1", () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`];
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const app = await startApp({ env: { APP_URL: baseUrl } });
  target = app.port;
  const gateway: Gateway = {
    app: {
      ...app,
      baseUrl,
      url: (path) => new URL(path, `${baseUrl}/`).toString(),
      client: (options) => new HttpClient(app.baseUrl, { origin: baseUrl, ...options }),
    },
    state: "up",
    newBuild: false,
    requests: [],
    hold(path) {
      let release = (): void => undefined;
      holds.set(path, new Promise((resolve) => (release = resolve)));
      return () => {
        holds.delete(path);
        release();
      };
    },
    disconnect() {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
  };
  try {
    await fn(gateway);
  } finally {
    gateway.disconnect();
    server.close();
    await app.stop();
  }
}
