import http from "node:http";
import path from "node:path";

import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");

// FINDING (medium, dev-only): `pnpm dev:web` binds Vite to 0.0.0.0 and lets
// `/@fs/` read any file under the repo root, so anyone on the developer's LAN
// or tailnet can download `.data/` (the dev SQLite database) and `env/*.env`.
// Flip `it.fails` to `it` once vite.config.ts binds loopback by default and
// narrows `server.fs.allow` to the source tree.
describe("Vite dev server exposure", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await createServer({
      configFile: path.join(PROJECT_ROOT, "vite.config.ts"),
      logLevel: "silent",
      server: { port: 0, strictPort: false },
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (address === null || address === undefined || typeof address === "string") {
      throw new Error("Vite did not report a TCP address");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server.close();
  });

  it.fails("binds only to loopback by default", () => {
    expect(server.config.server.host).toBe("127.0.0.1");
  });

  it.fails("refuses to serve deployment env files through /@fs/", async () => {
    const response = await fetch(`${baseUrl}/@fs${PROJECT_ROOT}/env/development.env`);
    expect(response.status).toBe(403);
  });

  it("does not grant cross-origin reads or accept foreign Host headers", async () => {
    const crossOrigin = await fetch(`${baseUrl}/@fs${PROJECT_ROOT}/env/development.env`, {
      headers: { origin: "https://evil.example" },
    });
    expect(crossOrigin.headers.get("access-control-allow-origin")).toBeNull();
    const reboundStatus = await new Promise<number>((resolve, reject) => {
      const url = new URL(baseUrl);
      http
        .get({ hostname: url.hostname, port: url.port, path: "/", headers: { host: "attacker.example" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on("error", reject);
    });
    expect(reboundStatus).toBe(403);
  });
});
