#!/usr/bin/env node
// Verifies a running development stack (compose.dev.yaml) through the Vite port:
//   - Vite proxies /api to workerd, whose health check reaches the Workspace DO,
//     SQLite store, and local R2 FILES binding
//   - Vite serves the SPA shell with its HMR client
//   - Vite serves its own source modules (for example the SPA's `/api.ts`
//     module) instead of the `/api` proxy forwarding them to workerd
//   - Worker-first API routing works through the proxy
//   - /ws traffic is proxied to workerd: plain HTTP requires an upgrade,
//     unauthenticated upgrades are rejected with 401, and foreign Origins with 403
// HMR and workerd watch are verified by editing source while the stack runs;
// see README.md.
//
// Usage: node scripts/check-dev-stack.mjs
//        DEV_STACK_URL=http://localhost:5173 node scripts/check-dev-stack.mjs
import net from "node:net";

const baseUrl = (process.env.DEV_STACK_URL ?? "http://localhost:5173").replace(/\/+$/, "");
const timeoutMs = Number(process.env.DEV_STACK_TIMEOUT_MS ?? 20_000);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(check, description) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${description}${lastError ? `: ${lastError.message}` : ""}`,
      );
    }
    await sleep(150);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function checkHealth() {
  const response = await fetch(`${baseUrl}/api/health`, { headers: { accept: "application/json" } });
  assert(response.status === 200, `GET /api/health returned ${response.status}`);
  const body = await response.json();
  assert(body.status === "ok", `health status was ${JSON.stringify(body.status)}`);
  for (const check of ["worker", "workspace", "storage", "files"]) {
    assert(body.checks?.[check] === "ok", `health check ${check} was ${JSON.stringify(body.checks?.[check])}`);
  }
  return `health ok: ${JSON.stringify(body.checks)}`;
}

async function checkSpa() {
  const response = await fetch(`${baseUrl}/`);
  assert(response.status === 200, `GET / returned ${response.status}`);
  assert(
    (response.headers.get("content-type") ?? "").includes("text/html"),
    "GET / was not served as HTML",
  );
  const html = await response.text();
  assert(html.includes('<div id="root">'), "SPA shell is missing #root");
  assert(html.includes("/@vite/client"), "SPA shell is missing the Vite HMR client");
  return "SPA shell served by Vite with HMR client";
}

async function checkViteModules() {
  // `/api.ts` is a Vite source module (`src/web/api.ts`) whose URL starts with
  // `/api`; it must be served as JavaScript by Vite, never forwarded to the
  // Worker as an API request (which would return JSON 404 and break the SPA).
  for (const modulePath of ["/api.ts", "/App.tsx"]) {
    const response = await fetch(`${baseUrl}${modulePath}`);
    assert(response.status === 200, `GET ${modulePath} returned ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    assert(
      contentType.includes("javascript"),
      `GET ${modulePath} was not served as JavaScript (content-type ${contentType})`,
    );
    const body = await response.text();
    assert(
      !body.includes('"error"') || body.includes("export "),
      `GET ${modulePath} looked like an API error body instead of a Vite module`,
    );
  }
  return "Vite source modules (/api.ts, /App.tsx) served as JavaScript rather than proxied to workerd";
}

async function checkWorkerFirstApi() {
  const response = await fetch(`${baseUrl}/api/does-not-exist`);
  assert(response.status === 404, `GET /api/does-not-exist returned ${response.status}`);
  assert(
    (response.headers.get("content-type") ?? "").includes("application/json"),
    "unknown API route was not JSON",
  );
  const body = await response.json();
  assert(body.error?.code === "not_found", `unexpected API error body: ${JSON.stringify(body)}`);
  return "unknown /api route handled by the Worker (JSON 404, not SPA HTML)";
}

function probeWebSocketUpgrade(origin = new URL("/ws", baseUrl).origin) {
  const url = new URL("/ws", baseUrl);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: url.hostname, port });
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timed out waiting for the /ws upgrade response"));
    }, 5_000);
    const finish = (result) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    socket.on("connect", () => {
      socket.write(
        [
          "GET /ws HTTP/1.1",
          `Host: ${url.host}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          `Origin: ${origin}`,
          "",
          "",
        ].join("\r\n"),
      );
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      const headerEnd = data.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const headerText = data.slice(0, headerEnd);
      const status = Number(headerText.split("\r\n")[0]?.split(" ")[1] ?? 0);
      if (status === 101) {
        finish({ status, headers: headerText, body: "" });
        return;
      }
      const body = data.slice(headerEnd + 4);
      const contentLength = /content-length:\s*(\d+)/i.exec(headerText);
      if (contentLength && Buffer.byteLength(body, "latin1") < Number(contentLength[1])) {
        return;
      }
      finish({ status, headers: headerText, body });
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("end", () => {
      if (data.length === 0) {
        clearTimeout(timer);
        reject(new Error("connection closed without an HTTP response"));
      }
    });
  });
}

function assertJsonError(response, expectedStatus, expectedCode, label) {
  assert(
    response.status === expectedStatus,
    `${label} returned HTTP ${response.status} instead of ${expectedStatus}`,
  );
  assert(
    (response.headers ?? "").toLowerCase().includes("content-type: application/json"),
    `${label} did not return JSON`,
  );
  const parsed = JSON.parse(response.body);
  assert(
    parsed.error?.code === expectedCode,
    `${label} returned unexpected error code ${JSON.stringify(parsed.error?.code)}`,
  );
  return parsed;
}

async function checkWebSocketProxy() {
  // Plain HTTP GET /ws is handled by the Worker through the proxy and asks for an upgrade.
  const plain = await fetch(`${baseUrl}/ws`, { headers: { accept: "application/json" } });
  const plainBody = await plain.json();
  assert(plain.status === 426, `GET /ws through Vite returned ${plain.status}`);
  assert(plainBody.error?.code === "upgrade_required", `unexpected GET /ws body: ${JSON.stringify(plainBody)}`);

  // An unauthenticated same-origin upgrade reaches workerd and is rejected before upgrade.
  const unauthenticated = await probeWebSocketUpgrade();
  assertJsonError(unauthenticated, 401, "unauthenticated", "unauthenticated /ws upgrade through Vite");

  // A cross-origin upgrade is rejected by the app's Origin check through the proxy.
  const foreign = await probeWebSocketUpgrade("https://evil.example");
  assertJsonError(foreign, 403, "origin_not_allowed", "cross-origin /ws upgrade through Vite");

  return "/ws proxied to workerd: plain GET 426, unauthenticated upgrade 401, foreign Origin 403 (all JSON)";
}

const checks = [
  ["API proxy and health", checkHealth],
  ["SPA shell", checkSpa],
  ["Vite module serving", checkViteModules],
  ["Worker-first API routing", checkWorkerFirstApi],
  ["WebSocket proxy", checkWebSocketProxy],
];

try {
  await poll(checkHealth, `${baseUrl}/api/health to become ready`);
  console.log(`Dev stack checks against ${baseUrl}`);
  for (const [name, run] of checks) {
    const detail = await run();
    console.log(`  ok  ${name}: ${detail}`);
  }
  console.log("Dev stack is healthy.");
} catch (error) {
  console.error(`Dev stack check failed against ${baseUrl}:`);
  console.error(`  ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
