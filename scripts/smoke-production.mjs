#!/usr/bin/env node
// Production-like smoke for the self-hosted Team Chat stack (compose.yaml).
//
// Builds the multi-stage production image, starts workerd + Caddy on loopback
// with Caddy's internal CA for `localhost` (no public DNS or ACME needed), and
// verifies:
//   - production image content and runtime hardening (no shell/build tools)
//   - Compose/container hardening: non-root 65532, read-only rootfs, dropped
//     capabilities, private backend network, read-only env file, named /data
//     volume, 30s stop grace period, no published workerd port
//   - HTTPS ingress through Caddy: internal-CA certificate, HTTP->HTTPS
//     redirect, SPA + fallback, hashed assets, gzip/zstd compression, Worker-
//     first API routing, and /ws upgrade rejection/proxying
//   - authenticated realtime through Caddy: first-run setup, a live WebSocket
//     handshake carrying the session cookie, and a pushed message.created event
//   - Caddy JSON access logs with request/response headers stripped
//   - application JSON logs on workerd stdout, plain-text workerd runtime logs,
//     and no canary secrets (cookies, Authorization, request bodies) in logs
//   - cross-feature chat through Caddy: Admin invite + second-Member
//     acceptance, Markdown + direct @mention source and structured Mentions,
//     live message.created/reaction.updated/read-state.updated WebSocket
//     events, Reaction add/remove counts and who-reacted, Conversation and
//     Thread read/mention clearing, and private-Channel non-member isolation
//   - Caddy active health checks against /api/health and 503 failover/recovery
//   - graceful workerd stop, /data volume ownership, and data persistence
//     across a workerd restart (backups/restores are verified in ticket 18)
//
// Everything runs on loopback ports 80/443 and is torn down (containers,
// volumes, networks, temp files) before the script exits.
//
// Usage: pnpm smoke:production
//        SMOKE_KEEP=1 pnpm smoke:production   # leave stack running for debugging
import crypto from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import WebSocket from "ws";

import * as ops from "./lib/ops.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILE = path.join(PROJECT_ROOT, "compose.yaml");
const IMAGE = ops.PINNED_IMAGES.app;
const WORKERD_IMAGE = ops.PINNED_IMAGES.workerd;
const CADDY_IMAGE = ops.PINNED_IMAGES.caddy;
const NODE_IMAGE = ops.PINNED_IMAGES.nodeBuild;
const LOCAL_HOST = "localhost";
const CANARIES = {
  cookie: "SMOKE_COOKIE_CANARY_7f1c2a",
  authorization: "SMOKE_AUTH_CANARY_9d2b4e",
  body: "SMOKE_BODY_CANARY_3e8a6c",
  attachmentFilename: "SMOKE_ATTACHMENT_FILENAME_CANARY_5a7d",
  attachmentBody: "SMOKE_ATTACHMENT_BODY_CANARY_2f9c",
};
const EXPECTED_HSTS = "max-age=31536000; includeSubDomains";
const EXPECTED_PERMISSIONS_POLICY =
  "camera=(), geolocation=(), microphone=(), payment=(), usb=()";
const EXPECTED_SPA_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const EXPECTED_ATTACHMENT_CSP = "default-src 'none'; sandbox";

// State captured by earlier checks and re-verified after the workerd restart.
let smokeSessionCookie;
let smokeGeneralChannelId;
let smokeAttachment;

const projectName = process.env.SMOKE_PROJECT ?? `team-chat-smoke-${Date.now().toString(36)}-${process.pid}`;
const keepStack = process.env.SMOKE_KEEP === "1";
const tmpDir = mkdtempSync(path.join(tmpdir(), "team-chat-production-smoke-"));
const localEnvFile = path.join(tmpDir, "production.env");
const rootCaFile = path.join(tmpDir, "caddy-root-ca.crt");

const composeConfig = {
  composeFile: COMPOSE_FILE,
  envFile: localEnvFile,
};

const composeEnv = {
  TEAM_CHAT_ENV_FILE: localEnvFile,
  TEAM_CHAT_HTTP_BIND: "127.0.0.1",
  TEAM_CHAT_HTTPS_BIND: "127.0.0.1",
};

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertCaddySecurityHeaders(
  response,
  label,
  { expectHsts = true, expectSpaCsp = false, expectAttachmentSandboxCsp = false } = {},
) {
  const hsts = response.headers["strict-transport-security"];
  if (expectHsts) {
    assert(
      hsts === EXPECTED_HSTS,
      `${label} Strict-Transport-Security was ${JSON.stringify(hsts)}`,
    );
  } else {
    assert(
      hsts === undefined,
      `${label} unexpectedly sent Strict-Transport-Security over HTTP: ${JSON.stringify(hsts)}`,
    );
  }
  assert(
    response.headers["x-frame-options"] === "DENY",
    `${label} X-Frame-Options was ${JSON.stringify(response.headers["x-frame-options"])}`,
  );
  assert(
    response.headers["x-content-type-options"] === "nosniff",
    `${label} X-Content-Type-Options was ${JSON.stringify(response.headers["x-content-type-options"])}`,
  );
  assert(
    response.headers["referrer-policy"] === "no-referrer",
    `${label} Referrer-Policy was ${JSON.stringify(response.headers["referrer-policy"])}`,
  );
  assert(
    response.headers["permissions-policy"] === EXPECTED_PERMISSIONS_POLICY,
    `${label} Permissions-Policy was ${JSON.stringify(response.headers["permissions-policy"])}`,
  );
  const csp = response.headers["content-security-policy"];
  if (expectSpaCsp) {
    assert(
      typeof csp === "string" && csp === EXPECTED_SPA_CSP,
      `${label} SPA Content-Security-Policy was ${JSON.stringify(csp)}`,
    );
  }
  if (expectAttachmentSandboxCsp) {
    assert(
      typeof csp === "string" && csp === EXPECTED_ATTACHMENT_CSP,
      `${label} Attachment Content-Security-Policy was ${JSON.stringify(csp)}`,
    );
  }
}

function run(command, args, options = {}) {
  return ops.run(command, args, {
    cwd: PROJECT_ROOT,
    ...options,
    env: { ...composeEnv, ...options.env },
  });
}

function compose(...args) {
  return ops.runCompose(composeConfig, projectName, args, {
    cwd: PROJECT_ROOT,
    env: composeEnv,
  });
}

const poll = ops.poll;

function containerId(service) {
  const ids = ops.listComposeContainers(projectName, service);
  assert(ids.length > 0, `No running container for service ${service}`);
  return ids[0];
}

const inspectContainer = ops.inspectContainer;

function serviceLogStreams(service) {
  // `docker logs` keeps the container streams separate: stdout (application
  // JSON logs / Caddy access logs) stays on stdout, stderr (workerd plain-text
  // runtime logs / Caddy runtime logs) stays on stderr.
  return ops.getContainerLogs(containerId(service), { cwd: PROJECT_ROOT, env: composeEnv });
}

function parseJsonLines(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return { json: JSON.parse(line), line };
      } catch {
        return { json: null, line };
      }
    });
}

function isRequestEvent(event) {
  return (
    event !== null &&
    typeof event === "object" &&
    event.event === "request" &&
    typeof event.method === "string" &&
    typeof event.path === "string" &&
    typeof event.status === "number"
  );
}

function request({
  scheme = "https",
  port,
  path: requestPath = "/",
  method = "GET",
  headers = {},
  body,
  ca,
  timeoutMs = 15_000,
}) {
  assert(Number.isInteger(port) && port > 0 && port <= 65_535, `Unexpected port ${port}`);
  return ops.requestHttp({
    scheme,
    host: "127.0.0.1",
    port,
    path: requestPath,
    method,
    headers: { Host: LOCAL_HOST, ...headers },
    body,
    ca,
    servername: LOCAL_HOST,
    timeoutMs,
  });
}

function decodeBody(response) {
  const encoding = String(response.headers["content-encoding"] ?? "").toLowerCase();
  if (encoding === "") {
    return response.rawBody;
  }
  if (encoding === "gzip") {
    return gunzipSync(response.rawBody);
  }
  if (encoding === "zstd") {
    return zstdDecompressSync(response.rawBody);
  }
  throw new Error(`Unsupported Content-Encoding: ${encoding}`);
}

function setCookieHeader(response) {
  const raw = response.headers["set-cookie"];
  if (raw === undefined) {
    return undefined;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values[0];
}

async function readSetupTokenFromLogs() {
  const streams = await poll(
    async () => {
      const candidate = serviceLogStreams("workerd");
      return candidate.stdout.includes("first-run setup required") ? candidate : undefined;
    },
    "the first-run setup log line",
    15_000,
    250,
  );
  for (const { json } of parseJsonLines(streams.stdout)) {
    if (json !== null && json.event === "setup" && typeof json.setupToken === "string") {
      return json.setupToken;
    }
  }
  throw new Error("first-run setup token was not found in the workerd logs");
}

function openCaddyWebSocket(ca, cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    const socket = new WebSocket("wss://localhost/ws", {
      ca,
      servername: "localhost",
      rejectUnauthorized: true,
      handshakeTimeout: 10_000,
      headers: {
        Origin: `https://${LOCAL_HOST}`,
        Cookie: cookie,
      },
    });
    socket.on("message", (data) => {
      try {
        events.push(JSON.parse(data.toString("utf8")));
      } catch {
        events.push({ raw: data.toString("utf8") });
      }
    });
    socket.on("open", () => resolve({ socket, events }));
    socket.on("error", (error) => reject(error));
    socket.on("unexpected-response", (_request, response) => {
      reject(new Error(`authenticated /ws upgrade through Caddy returned HTTP ${response.statusCode}`));
    });
  });
}

async function waitForWebSocketEvent(state, predicate, description) {
  return poll(
    async () => state.events.find(predicate),
    description,
    10_000,
    50,
  );
}

async function closeWebSocket(socket) {
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.terminate();
      resolve();
    }, 3_000);
    timer.unref();
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.close(1000, "smoke complete");
  });
}

function collectFiles(dir, prefix = "") {
  const entries = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      entries.push(`${relative}/`);
      entries.push(...collectFiles(path.join(dir, entry.name), relative));
    } else {
      entries.push(relative);
    }
  }
  return entries.sort();
}

function hasCapability(capabilities, expected) {
  return (capabilities ?? []).some(
    (capability) => String(capability).replace(/^CAP_/i, "").toUpperCase() === expected,
  );
}

function getRootCa() {
  const caddyId = containerId("caddy");
  const result = run(
    "docker",
    ["cp", `${caddyId}:/data/caddy/pki/authorities/local/root.crt`, rootCaFile],
    { allowFailure: true },
  );
  if (result.status !== 0 || !existsSync(rootCaFile)) {
    return undefined;
  }
  const pem = readFileSync(rootCaFile, "utf8");
  return pem.includes("BEGIN CERTIFICATE") ? pem : undefined;
}

async function waitForStackReady() {
  const ca = await poll(
    async () => {
      const candidate = getRootCa();
      if (candidate === undefined) {
        return undefined;
      }
      try {
        const response = await request({ port: 443, path: "/api/health", ca: candidate, timeoutMs: 3_000 });
        return response.status === 200 ? candidate : undefined;
      } catch {
        return undefined;
      }
    },
    "HTTPS /api/health through Caddy with Caddy's internal CA",
    90_000,
    500,
  );
  return ca;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function checkProductionImage() {
  const image = ops.inspectImage(IMAGE);
  assert(image !== null, `runtime image ${IMAGE} not found locally`);
  assert(
    image.Config.User === "65532:65532" || image.Config.User === "65532",
    `runtime image user was ${JSON.stringify(image.Config.User)}`,
  );
  const entrypoint = image.Config.Entrypoint ?? [];
  const cmd = image.Config.Cmd ?? [];
  assert(
    entrypoint[0] === "/usr/local/bin/workerd" || cmd[0] === "/usr/local/bin/workerd",
    `runtime image does not launch workerd: entrypoint=${JSON.stringify(entrypoint)} cmd=${JSON.stringify(cmd)}`,
  );
  const args = [...entrypoint, ...cmd];
  for (const flag of ["serve", "/app/wrangler.jsonc", "--experimental", "--data-dir=/data", "--env-file=/etc/team-chat/production.env"]) {
    assert(args.includes(flag), `runtime image command is missing ${flag}: ${JSON.stringify(args)}`);
  }
  assert(
    image.Config.Labels?.[ops.WORKERD_VERSION_LABEL] === ops.PINNED_IMAGES.workerdVersion,
    `runtime image label ${ops.WORKERD_VERSION_LABEL} is not ${ops.PINNED_IMAGES.workerdVersion}`,
  );

  const version = run("docker", ["run", "--rm", "--entrypoint", "/usr/local/bin/workerd", IMAGE, "--version"]);
  assert(
    version.stdout.includes("2026-12-14") || version.stdout.includes("1.20261214.1"),
    `workerd --version did not report the pinned 1.20261214.1 build: ${version.stdout.trim()}`,
  );

  // The runtime stage is distroless: no shell and no Node/build toolchain.
  const shell = run("docker", ["run", "--rm", "--entrypoint", "/bin/sh", IMAGE, "-c", "true"], {
    allowFailure: true,
  });
  assert(shell.status !== 0, "runtime image unexpectedly contains /bin/sh");
  const node = run("docker", ["run", "--rm", "--entrypoint", "/usr/local/bin/node", IMAGE, "--version"], {
    allowFailure: true,
  });
  assert(node.status !== 0, "runtime image unexpectedly contains Node");
  const pnpm = run("docker", ["run", "--rm", "--entrypoint", "/usr/local/bin/pnpm", IMAGE, "--version"], {
    allowFailure: true,
  });
  assert(pnpm.status !== 0, "runtime image unexpectedly contains pnpm");

  return `image ${IMAGE} runs pinned workerd (${version.stdout.trim().split("\n")[0]}), no shell/Node/pnpm; base ${WORKERD_IMAGE}`;
}

async function checkComposeConfiguration() {
  const { rendered: config } = ops.renderCompose(composeConfig, {
    projectName,
    cwd: PROJECT_ROOT,
    env: composeEnv,
  });
  const services = Object.keys(config.services ?? {}).sort();
  assert(
    services.join(",") === "caddy,workerd",
    `production stack must contain only workerd and caddy; found ${services.join(",")}`,
  );

  const workerd = config.services.workerd;
  assert(workerd.user === "65532:65532", `workerd user was ${JSON.stringify(workerd.user)}`);
  assert(workerd.read_only === true, "workerd root filesystem is not read-only");
  assert(
    Array.isArray(workerd.cap_drop) && workerd.cap_drop.includes("ALL"),
    `workerd cap_drop was ${JSON.stringify(workerd.cap_drop)}`,
  );
  assert(!workerd.cap_add || workerd.cap_add.length === 0, `workerd cap_add was ${JSON.stringify(workerd.cap_add)}`);
  assert(
    (workerd.security_opt ?? []).some((option) => option.includes("no-new-privileges")),
    "workerd is missing no-new-privileges",
  );
  const stopGrace = String(workerd.stop_grace_period ?? "");
  assert(stopGrace === "30s", `workerd stop_grace_period was ${JSON.stringify(workerd.stop_grace_period)}`);
  assert(!workerd.ports || workerd.ports.length === 0, "workerd must not publish any host ports");

  const envMount = (workerd.volumes ?? []).find((mount) => mount.target === "/etc/team-chat/production.env");
  assert(envMount !== undefined, "workerd has no env file mount");
  assert(envMount.type === "bind" && envMount.read_only === true, "workerd env file mount is not a read-only bind");
  assert(
    path.resolve(String(envMount.source)) === path.resolve(localEnvFile),
    `workerd env file source was ${envMount.source}`,
  );
  const dataMount = (workerd.volumes ?? []).find((mount) => mount.target === "/data");
  assert(dataMount !== undefined, "workerd has no /data mount");
  assert(dataMount.type === "volume", "workerd /data mount is not a named volume");

  const caddy = config.services.caddy;
  assert(caddy.image === CADDY_IMAGE, `caddy image was ${JSON.stringify(caddy.image)}`);
  assert(caddy.read_only === true, "caddy root filesystem is not read-only");
  assert(
    Array.isArray(caddy.cap_drop) && caddy.cap_drop.includes("ALL"),
    `caddy cap_drop was ${JSON.stringify(caddy.cap_drop)}`,
  );
  assert(
    Array.isArray(caddy.cap_add) && caddy.cap_add.includes("NET_BIND_SERVICE"),
    `caddy cap_add was ${JSON.stringify(caddy.cap_add)}`,
  );
  const caddyPorts = caddy.ports ?? [];
  for (const [target, protocol] of [
    [80, "tcp"],
    [443, "tcp"],
    [443, "udp"],
  ]) {
    const port = caddyPorts.find((entry) => entry.target === target && entry.protocol === protocol);
    assert(port !== undefined, `caddy does not publish ${target}/${protocol}: ${JSON.stringify(caddyPorts)}`);
    assert(port.host_ip === "127.0.0.1", `caddy ${target}/${protocol} bound to ${JSON.stringify(port.host_ip)}`);
    assert(String(port.published) === String(target), `caddy ${target}/${protocol} published as ${JSON.stringify(port.published)}`);
  }

  const backend = config.networks?.backend;
  assert(backend?.internal === true, "backend network is not internal/private");
  const workerdNetworkKeys = Object.keys(workerd.networks ?? {});
  assert(
    workerdNetworkKeys.length === 1 && workerdNetworkKeys[0] === "backend",
    `workerd must be attached only to the private backend network: ${JSON.stringify(workerdNetworkKeys)}`,
  );
  const caddyNetworkKeys = Object.keys(caddy.networks ?? {});
  assert(
    caddyNetworkKeys.includes("backend") && caddyNetworkKeys.includes("edge"),
    `caddy networks were ${JSON.stringify(caddyNetworkKeys)}`,
  );

  return `services=${services.join(",")}; workerd read_only/non-root/cap_drop ALL/no ports/30s grace/private backend; caddy ${CADDY_IMAGE} ports 80+443`;
}

async function checkContainerHardening() {
  const workerdId = containerId("workerd");
  const caddyId = containerId("caddy");
  const workerd = inspectContainer(workerdId);
  const caddy = inspectContainer(caddyId);
  const backendNetworkName = `${projectName}_backend`;
  const edgeNetworkName = `${projectName}_edge`;

  assert(workerd.State.Status === "running", `workerd status is ${workerd.State.Status}`);
  assert(workerd.Config.User === "65532:65532", `workerd container user was ${JSON.stringify(workerd.Config.User)}`);
  assert(workerd.HostConfig.ReadonlyRootfs === true, "workerd container rootfs is not read-only");
  assert(hasCapability(workerd.HostConfig.CapDrop, "ALL"), `workerd CapDrop was ${JSON.stringify(workerd.HostConfig.CapDrop)}`);
  assert(!workerd.HostConfig.CapAdd || workerd.HostConfig.CapAdd.length === 0, "workerd has added capabilities");
  assert(
    (workerd.HostConfig.SecurityOpt ?? []).some((option) => option.includes("no-new-privileges")),
    "workerd container is missing no-new-privileges",
  );
  assert(
    Object.keys(workerd.HostConfig.PortBindings ?? {}).length === 0,
    `workerd publishes host ports: ${JSON.stringify(workerd.HostConfig.PortBindings)}`,
  );
  const workerdNetworks = Object.keys(workerd.NetworkSettings.Networks ?? {});
  assert(
    workerdNetworks.length === 1 && workerdNetworks[0] === backendNetworkName,
    `workerd containers networks were ${JSON.stringify(workerdNetworks)}`,
  );

  const backend = JSON.parse(run("docker", ["network", "inspect", backendNetworkName]).stdout)[0];
  assert(backend.Internal === true, "docker backend network is not internal");

  const dataMount = (workerd.Mounts ?? []).find((mount) => mount.Destination === "/data");
  assert(dataMount !== undefined && dataMount.Type === "volume", "workerd /data is not a named volume mount");
  assert(dataMount.RW === true, "workerd /data volume mount is not writable");
  const envMount = (workerd.Mounts ?? []).find((mount) => mount.Destination === "/etc/team-chat/production.env");
  assert(envMount !== undefined, "workerd env file mount is missing");
  assert(envMount.RW === false && envMount.Type === "bind", "workerd env file mount is not read-only");

  assert(caddy.State.Status === "running", `caddy status is ${caddy.State.Status}`);
  assert(caddy.Config.Image === CADDY_IMAGE || caddy.Image.includes("caddy"), `caddy image was ${caddy.Config.Image}`);
  assert(caddy.HostConfig.ReadonlyRootfs === true, "caddy container rootfs is not read-only");
  assert(hasCapability(caddy.HostConfig.CapDrop, "ALL"), "caddy CapDrop is not ALL");
  assert(
    hasCapability(caddy.HostConfig.CapAdd, "NET_BIND_SERVICE"),
    `caddy CapAdd was ${JSON.stringify(caddy.HostConfig.CapAdd)}`,
  );
  const caddyBindings = caddy.HostConfig.PortBindings ?? {};
  for (const port of ["80/tcp", "443/tcp", "443/udp"]) {
    const bindings = caddyBindings[port];
    assert(Array.isArray(bindings) && bindings.length > 0, `caddy is not publishing ${port}`);
    for (const binding of bindings) {
      assert(binding.HostIp === "127.0.0.1", `caddy ${port} bound to ${JSON.stringify(binding.HostIp)} instead of loopback`);
    }
  }
  const caddyNetworks = Object.keys(caddy.NetworkSettings.Networks ?? {}).sort();
  assert(
    caddyNetworks.includes(backendNetworkName) && caddyNetworks.includes(edgeNetworkName),
    `caddy networks were ${JSON.stringify(caddyNetworks)}`,
  );
  const caddyfileMount = (caddy.Mounts ?? []).find((mount) => mount.Destination === "/etc/caddy/Caddyfile");
  assert(caddyfileMount !== undefined && caddyfileMount.RW === false, "Caddyfile is not mounted read-only");
  assert(
    path.resolve(String(caddyfileMount.Source)) === path.resolve(PROJECT_ROOT, "docker", "Caddyfile"),
    `Caddyfile source was ${caddyfileMount.Source}`,
  );
  assert(
    (caddy.Mounts ?? []).some((mount) => mount.Destination === "/data" && mount.Type === "volume"),
    "Caddy data volume (TLS certificates) is missing",
  );

  // The data volume must be owned by 65532 so restores/backups keep working.
  const stat = run("docker", [
    "run",
    "--rm",
    "-v",
    `${dataMount.Name}:/data:ro`,
    "--entrypoint",
    "/usr/local/bin/node",
    NODE_IMAGE,
    "-e",
    'const fs=require("node:fs");for(const p of ["/data","/data/team-chat-Workspace"]){const s=fs.statSync(p);console.log(s.uid+":"+s.gid+" "+p)}',
  ]);
  assert(
    stat.stdout.includes("65532:65532 /data"),
    `data volume ownership was ${JSON.stringify(stat.stdout.trim())}`,
  );
  assert(
    stat.stdout.includes("65532:65532 /data/team-chat-Workspace"),
    `Workspace state ownership was ${JSON.stringify(stat.stdout.trim())}`,
  );

  return `workerd uid 65532, read-only rootfs, cap_drop ALL, no host ports, only ${backendNetworkName}; caddy read-only, cap_drop ALL + NET_BIND_SERVICE, loopback 80/443; volume ${dataMount.Name} owned by 65532`;
}

async function checkTlsAndIngress(ca) {
  // TLS with Caddy's internal CA for localhost.
  const health = await request({
    port: 443,
    path: "/api/health",
    ca,
    headers: { "Accept": "application/json" },
  });
  assert(health.status === 200, `HTTPS /api/health returned ${health.status}`);
  assert(health.tls?.authorized === true, "TLS certificate was not authorized by the extracted Caddy root CA");
  assert(
    typeof health.tls.protocol === "string" && health.tls.protocol.startsWith("TLSv1."),
    `unexpected TLS protocol ${JSON.stringify(health.tls?.protocol)}`,
  );
  const issuer = health.tls.cert?.issuer?.CN ?? "";
  assert(/caddy/i.test(issuer), `TLS certificate issuer was not Caddy's internal CA: ${JSON.stringify(issuer)}`);
  const healthBody = JSON.parse(health.text);
  assert(
    healthBody.status === "ok" &&
      healthBody.checks?.worker === "ok" &&
      healthBody.checks?.workspace === "ok" &&
      healthBody.checks?.storage === "ok" &&
      healthBody.checks?.files === "ok",
    `unexpected health body: ${health.text}`,
  );
  assertCaddySecurityHeaders(health, "HTTPS /api/health");

  // Caddy's automatic HTTP -> HTTPS redirect must not emit HSTS over plain HTTP.
  const redirect = await request({ scheme: "http", port: 80, path: "/api/health" });
  assert(redirect.status === 308, `HTTP /api/health returned ${redirect.status} instead of 308 redirect`);
  assert(
    String(redirect.headers.location ?? "") === `https://${LOCAL_HOST}/api/health`,
    `HTTP redirect location was ${JSON.stringify(redirect.headers.location)}`,
  );
  assert(
    redirect.headers["strict-transport-security"] === undefined,
    `HTTP redirect unexpectedly included HSTS: ${JSON.stringify(redirect.headers["strict-transport-security"])}`,
  );

  // SPA at the root and SPA fallback through Caddy (Caddy never serves the SPA).
  const index = await request({ port: 443, path: "/", ca });
  assert(index.status === 200, `HTTPS / returned ${index.status}`);
  assert(String(index.headers["content-type"] ?? "").includes("text/html"), "GET / was not HTML");
  assert(index.text.includes('<div id="root">'), "SPA shell is missing #root");
  assert(index.text.includes("/assets/"), "SPA shell does not reference built assets");
  assert(!index.text.includes("/@vite/client"), "SPA shell references the Vite dev client");
  assert(
    index.headers["cache-control"] === "public, max-age=0, must-revalidate",
    `SPA cache-control was ${JSON.stringify(index.headers["cache-control"])}`,
  );
  assertCaddySecurityHeaders(index, "HTTPS /", { expectSpaCsp: true });
  const fallback = await request({ port: 443, path: "/channels/general/threads/42", ca });
  assert(fallback.status === 200 && fallback.text === index.text, "SPA fallback did not return index.html");
  assertCaddySecurityHeaders(fallback, "HTTPS SPA fallback", { expectSpaCsp: true });

  // Hashed assets: immutable caching and compression through Caddy.
  const scriptPath = /<script[^>]+src="([^"]+\.js)"/.exec(index.text)?.[1];
  assert(scriptPath !== undefined && /^\/assets\/.+\.js$/.test(scriptPath), `could not find hashed SPA script in index: ${index.text}`);
  const identity = await request({ port: 443, path: scriptPath, ca });
  assert(identity.status === 200, `hashed asset ${scriptPath} returned ${identity.status}`);
  assert(String(identity.headers["content-type"] ?? "").includes("javascript"), "hashed asset is not JavaScript");
  assert(
    identity.headers["cache-control"] === "public, max-age=31536000, immutable",
    `hashed asset cache-control was ${JSON.stringify(identity.headers["cache-control"])}`,
  );
  assertCaddySecurityHeaders(identity, `HTTPS ${scriptPath}`);
  assert(identity.rawBody.length > 1_000, "hashed asset body is unexpectedly small");
  assert(identity.headers["content-encoding"] === undefined, "identity request unexpectedly compressed");

  const gzip = await request({
    port: 443,
    path: scriptPath,
    ca,
    headers: { "Accept-Encoding": "gzip" },
  });
  assert(gzip.status === 200, `gzip asset request returned ${gzip.status}`);
  assert(gzip.headers["content-encoding"] === "gzip", `gzip response had content-encoding ${JSON.stringify(gzip.headers["content-encoding"])}`);
  assert(String(gzip.headers.vary ?? "").toLowerCase().includes("accept-encoding"), "compressed response is missing Vary: Accept-Encoding");
  assert(decodeBody(gzip).equals(identity.rawBody), "gzip-decoded asset does not match the identity response");
  assert(gzip.rawBody.length < identity.rawBody.length, "gzip response was not smaller than identity");

  const zstd = await request({
    port: 443,
    path: scriptPath,
    ca,
    headers: { "Accept-Encoding": "zstd, gzip" },
  });
  assert(zstd.status === 200, `zstd asset request returned ${zstd.status}`);
  assert(zstd.headers["content-encoding"] === "zstd", `zstd response had content-encoding ${JSON.stringify(zstd.headers["content-encoding"])}`);
  assert(decodeBody(zstd).equals(identity.rawBody), "zstd-decoded asset does not match the identity response");

  // Worker-first API (never SPA HTML) and missing hashed asset 404 through Caddy.
  const notFound = await request({ port: 443, path: "/api/does-not-exist", ca });
  assert(notFound.status === 404, `GET /api/does-not-exist returned ${notFound.status}`);
  assert(String(notFound.headers["content-type"] ?? "").includes("application/json"), "unknown API route did not return JSON");
  assert(
    JSON.stringify(JSON.parse(notFound.text)) === JSON.stringify({ error: { code: "not_found", message: "Not found" } }),
    `unexpected API 404 body: ${notFound.text}`,
  );
  assertCaddySecurityHeaders(notFound, "HTTPS /api/does-not-exist");

  // Edge IP-header overwrite: sending distinct spoofed X-Team-Chat-Client-Ip
  // values from the same client must NOT bypass per-IP rate limiting because
  // Caddy overwrites X-Team-Chat-Client-Ip with {remote_host}.
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const inspect = await request({
      port: 443,
      path: "/api/invites/inspect",
      method: "POST",
      ca,
      headers: {
        "Content-Type": "application/json",
        Origin: `https://${LOCAL_HOST}`,
        "X-Team-Chat-Client-Ip": `203.0.113.${attempt}`,
      },
      body: JSON.stringify({ token: "inv_smoke-spoof-ip-check-token" }),
    });
    assert(
      inspect.status === 404,
      `spoofed-IP invite inspect attempt ${attempt} returned ${inspect.status} (expected 404): ${inspect.text.slice(0, 200)}`,
    );
  }
  const throttled = await request({
    port: 443,
    path: "/api/invites/inspect",
    method: "POST",
    ca,
    headers: {
      "Content-Type": "application/json",
      Origin: `https://${LOCAL_HOST}`,
      "X-Team-Chat-Client-Ip": "203.0.113.11",
    },
    body: JSON.stringify({ token: "inv_smoke-spoof-ip-check-token" }),
  });
  assert(
    throttled.status === 429 && JSON.parse(throttled.text).error?.code === "rate_limited",
    `spoofed X-Team-Chat-Client-Ip bypassed per-IP rate limit through Caddy: ${throttled.status} ${throttled.text.slice(0, 200)}`,
  );
  assert(
    Number(throttled.headers["retry-after"]) > 0,
    `429 invite inspect missing Retry-After header: ${JSON.stringify(throttled.headers["retry-after"])}`,
  );
  const missingAsset = await request({ port: 443, path: "/assets/missing-00000000.js", ca });
  assert(missingAsset.status === 404, `missing hashed asset returned ${missingAsset.status}`);
  assert(!String(missingAsset.headers["content-type"] ?? "").includes("text/html"), "missing asset fell through to SPA HTML");

  // WebSocket upgrades are proxied to workerd: an unauthenticated same-origin
  // upgrade is rejected with the app's structured 401, and a foreign Origin is
  // rejected with 403 before any upgrade. Authenticated WS traffic is verified
  // in the next check.
  const wsKey = crypto.randomBytes(16).toString("base64");
  const unauthenticatedWs = await request({
    port: 443,
    path: "/ws",
    ca,
    headers: {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": wsKey,
      Origin: `https://${LOCAL_HOST}`,
    },
  });
  assert(unauthenticatedWs.status === 401, `/ws unauthenticated upgrade through Caddy returned ${unauthenticatedWs.status}`);
  assert(
    String(unauthenticatedWs.headers["content-type"] ?? "").includes("application/json"),
    "/ws unauthenticated upgrade through Caddy did not return JSON",
  );
  assert(
    JSON.parse(unauthenticatedWs.text).error?.code === "unauthenticated",
    `unexpected /ws 401 body through Caddy: ${unauthenticatedWs.text}`,
  );
  const foreignOriginWs = await request({
    port: 443,
    path: "/ws",
    ca,
    headers: {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
      Origin: "https://evil.example",
    },
  });
  assert(foreignOriginWs.status === 403, `/ws foreign-Origin upgrade through Caddy returned ${foreignOriginWs.status}`);
  assert(
    JSON.parse(foreignOriginWs.text).error?.code === "origin_not_allowed",
    `unexpected /ws 403 body through Caddy: ${foreignOriginWs.text}`,
  );

  // Sensitive values that must never reach logs (headers/body).
  const canaryGet = await request({
    port: 443,
    path: "/api/health",
    ca,
    headers: {
      Cookie: `session=${CANARIES.cookie}`,
      Authorization: `Bearer ${CANARIES.authorization}`,
    },
  });
  assert(canaryGet.status === 200, `canary GET /api/health returned ${canaryGet.status}`);
  const canaryPost = await request({
    port: 443,
    path: "/api/health",
    method: "POST",
    ca,
    headers: {
      "Content-Type": "application/json",
      Cookie: `session=${CANARIES.cookie}`,
      Authorization: `Bearer ${CANARIES.authorization}`,
    },
    body: JSON.stringify({
      password: CANARIES.body,
      token: CANARIES.body,
      message: CANARIES.body,
      attachment: CANARIES.body,
    }),
  });
  assert(canaryPost.status === 405, `canary POST /api/health returned ${canaryPost.status}`);

  return `TLS internal CA (${health.tls.protocol}, issuer "${issuer}"), HTTP 308->HTTPS, Caddy security headers (HSTS, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy, SPA CSP), spoofed X-Team-Chat-Client-Ip overwritten at edge (429 on 11th inspect), SPA + fallback, gzip+zstd assets, Worker-first API 404, /ws rejects unauthenticated 401 and foreign Origin 403 through Caddy, canaries sent`;
}

async function checkRealtimeThroughCaddy(ca) {
  // Complete first-run setup through Caddy using the token from startup logs.
  const setupToken = await readSetupTokenFromLogs();
  const adminPassword = "smoke-admin-password-123";
  const setup = await request({
    port: 443,
    path: "/api/setup",
    method: "POST",
    ca,
    headers: {
      "Content-Type": "application/json",
      Origin: `https://${LOCAL_HOST}`,
    },
    body: JSON.stringify({
      setupToken,
      workspaceName: "Production Smoke Workspace",
      email: "smoke-admin@example.test",
      handle: "smoke-admin",
      displayName: "Smoke Admin",
      password: adminPassword,
    }),
  });
  assert(setup.status === 201, `POST /api/setup through Caddy returned ${setup.status}: ${setup.text.slice(0, 300)}`);
  const setupCookie = setCookieHeader(setup);
  assert(setupCookie !== undefined && setupCookie.startsWith("team_chat_session="), "setup response did not set a session cookie");
  const cookie = setupCookie.split(";")[0];
  const session = JSON.parse(setup.text);
  const generalChannelId = session.generalChannel?.id;
  assert(typeof generalChannelId === "string", `setup response is missing generalChannel.id: ${setup.text.slice(0, 300)}`);
  // Later checks (Attachments, post-restart persistence) reuse this session.
  smokeSessionCookie = cookie;
  smokeGeneralChannelId = generalChannelId;

  // Open an authenticated WebSocket through Caddy with the session cookie.
  const realtime = await openCaddyWebSocket(ca, cookie);
  try {
    const clientMessageId = "smoke-realtime-message-1";
    const body = "Realtime smoke message through Caddy";
    const sent = await request({
      port: 443,
      path: `/api/conversations/${generalChannelId}/messages`,
      method: "POST",
      ca,
      headers: {
        "Content-Type": "application/json",
        Origin: `https://${LOCAL_HOST}`,
        Cookie: cookie,
      },
      body: JSON.stringify({ body, clientMessageId }),
    });
    assert(sent.status === 201, `POST Message through Caddy returned ${sent.status}: ${sent.text.slice(0, 300)}`);
    const sentMessage = JSON.parse(sent.text).message;
    assert(typeof sentMessage?.id === "string", "Message send response is missing the canonical Message");

    const event = await waitForWebSocketEvent(
      realtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "message.created" &&
        candidate.payload?.message?.id === sentMessage.id,
      "a message.created event pushed over the authenticated WebSocket through Caddy",
    );
    assert(event.payload.conversationId === generalChannelId, `event conversationId was ${JSON.stringify(event.payload.conversationId)}`);
    assert(event.payload.sequence === 1, `event sequence was ${JSON.stringify(event.payload.sequence)}`);
    assert(event.payload.clientMessageId === clientMessageId, "event clientMessageId does not match the send");
    assert(event.payload.rootMessageId === null, "root Message event carried a rootMessageId");
    assert(event.payload.message.body === body, "event Message body does not match the sent Message");
    assert(event.payload.message.author?.handle === "smoke-admin", "event author handle was unexpected");
    assert(event.payload.message.author?.email === undefined, "event Message author leaked an email address");
    assert(
      !JSON.stringify(event).includes("smoke-admin@example.test"),
      "event leaked the author's email address",
    );
  } finally {
    await closeWebSocket(realtime.socket);
  }

  // Give Caddy's access log a moment to record the closed WebSocket upgrade.
  const accessLogs = await poll(
    async () => {
      const entries = parseJsonLines(serviceLogStreams("caddy").stdout)
        .map(({ json }) => json)
        .filter((entry) => entry !== null && String(entry.logger ?? "").startsWith("http.log.access"));
      return entries.some(
        (entry) =>
          entry.request?.method === "GET" &&
          entry.request?.uri === "/ws" &&
          (entry.status === 101 || entry.status === 401),
      )
        ? entries
        : undefined;
    },
    "Caddy access logs for the WebSocket upgrade",
    10_000,
    250,
  );
  const ws101 = accessLogs.find(
    (entry) => entry.request?.method === "GET" && entry.request?.uri === "/ws" && entry.status === 101,
  );
  assert(ws101 !== undefined, "Caddy access log has no /ws 101 entry for the authenticated WebSocket");
  assert(ws101.request?.headers === undefined, "Caddy access log leaked request headers on /ws 101");

  return `setup + authenticated WebSocket through Caddy (101, session cookie, Origin), live message.created event received; /ws 101 recorded in Caddy access logs`;
}

async function checkAttachmentsThroughCaddy(ca) {
  assert(
    typeof smokeSessionCookie === "string" && typeof smokeGeneralChannelId === "string",
    "Attachment smoke requires the earlier setup session",
  );
  const origin = `https://${LOCAL_HOST}`;
  const pngBytes = Buffer.from("smoke-png-attachment-bytes");
  const htmlBytes = Buffer.from(`<!doctype html><p>${CANARIES.attachmentBody}</p>`);
  const filenameCanary = `${CANARIES.attachmentFilename}.html`;

  // Stream two raw files through Caddy: a safe raster image and an HTML download.
  const uploads = [];
  for (const file of [
    { headerFilename: "smoke%20image.png", expectedFilename: "smoke image.png", bytes: pngBytes, contentType: "image/png" },
    { headerFilename: encodeURIComponent(filenameCanary), expectedFilename: filenameCanary, bytes: htmlBytes, contentType: "text/html" },
  ]) {
    const response = await request({
      port: 443,
      path: "/api/attachments",
      method: "POST",
      ca,
      headers: {
        "Content-Type": file.contentType,
        "X-Team-Chat-Filename": file.headerFilename,
        Origin: origin,
        Cookie: smokeSessionCookie,
      },
      body: file.bytes,
    });
    assert(
      response.status === 201,
      `POST /api/attachments through Caddy returned ${response.status}: ${response.text.slice(0, 300)}`,
    );
    const body = JSON.parse(response.text);
    assert(
      typeof body?.attachment?.id === "string" && body.attachment.id.startsWith("att_"),
      `upload response is missing an opaque Attachment ID: ${response.text.slice(0, 200)}`,
    );
    assert(typeof body.expiresAt === "string", "upload response is missing expiresAt");
    assert(
      body.attachment.filename === file.expectedFilename,
      `uploaded filename was ${JSON.stringify(body.attachment.filename)}`,
    );
    assert(
      body.attachment.byteSize === file.bytes.length,
      `uploaded byteSize ${String(body.attachment.byteSize)} did not match the streamed length ${file.bytes.length}`,
    );
    uploads.push({ ...body.attachment, expectedBytes: file.bytes });
  }

  // Claim both Attachments on one Message.
  const sent = await request({
    port: 443,
    path: `/api/conversations/${smokeGeneralChannelId}/messages`,
    method: "POST",
    ca,
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      Cookie: smokeSessionCookie,
    },
    body: JSON.stringify({
      body: "Attachment smoke message",
      clientMessageId: "smoke-attachment-message-1",
      attachmentIds: uploads.map((upload) => upload.id),
    }),
  });
  assert(
    sent.status === 201,
    `Attachment Message send through Caddy returned ${sent.status}: ${sent.text.slice(0, 300)}`,
  );
  const message = JSON.parse(sent.text).message;
  assert(
    Array.isArray(message?.attachments) && message.attachments.length === 2,
    `Message response is missing Attachment metadata: ${sent.text.slice(0, 300)}`,
  );
  assert(
    message.attachments[0].id === uploads[0].id && message.attachments[1].id === uploads[1].id,
    "Message Attachment order or IDs differ from the claimed uploads",
  );

  // Safe raster images stream inline; HTML downloads with attachment disposition and nosniff.
  const pngDownload = await request({
    port: 443,
    path: `/api/attachments/${uploads[0].id}`,
    ca,
    headers: { Cookie: smokeSessionCookie },
  });
  assert(pngDownload.status === 200, `PNG Attachment download returned ${pngDownload.status}`);
  assert(
    pngDownload.rawBody.equals(pngBytes),
    "PNG Attachment bytes did not round-trip through Caddy and local R2",
  );
  assert(String(pngDownload.headers["content-type"] ?? "") === "image/png", `PNG content-type was ${JSON.stringify(pngDownload.headers["content-type"])}`);
  assert(String(pngDownload.headers["content-disposition"] ?? "").startsWith("inline; "), `PNG disposition was ${JSON.stringify(pngDownload.headers["content-disposition"])}`);
  assertCaddySecurityHeaders(pngDownload, "PNG Attachment download", { expectAttachmentSandboxCsp: true });

  const htmlDownload = await request({
    port: 443,
    path: `/api/attachments/${uploads[1].id}`,
    ca,
    headers: { Cookie: smokeSessionCookie },
  });
  assert(htmlDownload.status === 200, `HTML Attachment download returned ${htmlDownload.status}`);
  assert(
    htmlDownload.rawBody.equals(htmlBytes),
    "HTML Attachment bytes did not round-trip through Caddy and local R2",
  );
  assert(String(htmlDownload.headers["content-type"] ?? "") === "text/html", `HTML content-type was ${JSON.stringify(htmlDownload.headers["content-type"])}`);
  assert(String(htmlDownload.headers["content-disposition"] ?? "").startsWith("attachment; "), `HTML disposition was ${JSON.stringify(htmlDownload.headers["content-disposition"])}`);
  assertCaddySecurityHeaders(htmlDownload, "HTML Attachment download", { expectAttachmentSandboxCsp: true });

  // Unauthenticated downloads are rejected; cross-origin uploads are rejected.
  const anonymousDownload = await request({
    port: 443,
    path: `/api/attachments/${uploads[0].id}`,
    ca,
  });
  assert(anonymousDownload.status === 401, `unauthenticated Attachment download returned ${anonymousDownload.status}`);
  const crossOriginUpload = await request({
    port: 443,
    path: "/api/attachments",
    method: "POST",
    ca,
    headers: {
      "Content-Type": "text/plain",
      "X-Team-Chat-Filename": "cross-origin.txt",
      Origin: "https://evil.example",
      Cookie: smokeSessionCookie,
    },
    body: Buffer.from("blocked"),
  });
  assert(crossOriginUpload.status === 403, `cross-origin Attachment upload returned ${crossOriginUpload.status}`);
  assert(JSON.parse(crossOriginUpload.text).error?.code === "origin_not_allowed", `unexpected cross-origin upload body: ${crossOriginUpload.text}`);

  smokeAttachment = { id: uploads[0].id, filename: uploads[0].filename, bytes: pngBytes };
  return `2 streamed uploads + Attachment Message + inline PNG and attachment HTML downloads through Caddy; bytes round-tripped through local R2; unauthenticated 401 and cross-origin upload 403`;
}

async function checkCrossFeatureChatThroughCaddy(ca) {
  assert(
    typeof smokeSessionCookie === "string" && typeof smokeGeneralChannelId === "string",
    "Cross-feature chat smoke requires the earlier setup session",
  );
  const origin = `https://${LOCAL_HOST}`;
  const adminCookie = smokeSessionCookie;
  const jsonHeaders = { "Content-Type": "application/json", Origin: origin };
  const sessionCookieFrom = (response, label) => {
    const header = setCookieHeader(response);
    assert(
      header !== undefined && header.startsWith("team_chat_session="),
      `${label} did not set a session cookie`,
    );
    return header.split(";")[0];
  };

  // Admin invites a second Member over Caddy; the raw token travels only in
  // the returned link fragment and the acceptance POST body.
  const bobEmail = "smoke-member@example.test";
  const bobHandle = "smoke-member";
  const bobDisplayName = "Smoke Member";
  const bobPassword = "smoke-member-password-123";
  const inviteResponse = await request({
    port: 443,
    path: "/api/admin/invites",
    method: "POST",
    ca,
    headers: { ...jsonHeaders, Cookie: adminCookie },
    body: JSON.stringify({ email: bobEmail }),
  });
  assert(
    inviteResponse.status === 201,
    `POST /api/admin/invites through Caddy returned ${inviteResponse.status}: ${inviteResponse.text.slice(0, 300)}`,
  );
  const inviteUrl = JSON.parse(inviteResponse.text).inviteUrl;
  assert(typeof inviteUrl === "string", "invite creation response is missing inviteUrl");
  const parsedInvite = new URL(inviteUrl);
  assert(parsedInvite.search === "", `invite link carried a query string: ${inviteUrl}`);
  const inviteToken = parsedInvite.hash.replace(/^#/, "");
  assert(inviteToken.startsWith("inv_"), `invite link did not carry a raw token in the fragment: ${inviteUrl}`);

  const acceptResponse = await request({
    port: 443,
    path: "/api/invites/accept",
    method: "POST",
    ca,
    headers: jsonHeaders,
    body: JSON.stringify({
      token: inviteToken,
      handle: bobHandle,
      displayName: bobDisplayName,
      password: bobPassword,
    }),
  });
  assert(
    acceptResponse.status === 201,
    `POST /api/invites/accept through Caddy returned ${acceptResponse.status}: ${acceptResponse.text.slice(0, 300)}`,
  );
  const bobCookie = sessionCookieFrom(acceptResponse, "invite acceptance");
  const bobSession = JSON.parse(acceptResponse.text);
  const bobUserId = bobSession.user?.id;
  assert(typeof bobUserId === "string", "invite acceptance response is missing the new Member id");

  const bobRealtime = await openCaddyWebSocket(ca, bobCookie);
  try {
    const getConversations = async () => {
      const response = await request({
        port: 443,
        path: "/api/conversations",
        ca,
        headers: { Cookie: bobCookie },
      });
      assert(response.status === 200, `GET /api/conversations through Caddy returned ${response.status}`);
      const general = JSON.parse(response.text).conversations?.find(
        (conversation) => conversation.id === smokeGeneralChannelId,
      );
      assert(general !== undefined, "Bob's sidebar is missing #general");
      return general;
    };
    const getMentions = async () => {
      const response = await request({
        port: 443,
        path: "/api/mentions",
        ca,
        headers: { Cookie: bobCookie },
      });
      assert(response.status === 200, `GET /api/mentions through Caddy returned ${response.status}`);
      return JSON.parse(response.text).mentions ?? [];
    };

    // An Admin root Message carries Markdown, raw HTML (source preserved), and
    // a direct @handle Mention. The Mention resolves only for the active Member.
    const mentionBody = `Cross-feature **Markdown** check for @${bobHandle} with \`inline code\` and <script>alert(1)</script>`;
    const sent = await request({
      port: 443,
      path: `/api/conversations/${smokeGeneralChannelId}/messages`,
      method: "POST",
      ca,
      headers: { ...jsonHeaders, Cookie: adminCookie },
      body: JSON.stringify({
        body: mentionBody,
        clientMessageId: "smoke-cross-feature-mention-1",
      }),
    });
    assert(
      sent.status === 201,
      `mention Message send through Caddy returned ${sent.status}: ${sent.text.slice(0, 300)}`,
    );
    const root = JSON.parse(sent.text).message;
    assert(root.body === mentionBody, "Message source (Markdown/raw HTML/mention) did not round-trip verbatim through Caddy");
    assert(
      Array.isArray(root.mentions) &&
        root.mentions.length === 1 &&
        root.mentions[0].id === bobUserId &&
        root.mentions[0].handle === bobHandle,
      `Message Mention did not resolve to the invited Member: ${JSON.stringify(root.mentions)}`,
    );
    assert(!JSON.stringify(root).includes(bobEmail), "Message payload leaked the mentioned Member's email");
    assert(
      Array.isArray(root.reactions) && root.reactions.length === 0,
      "new mention Message unexpectedly carried Reactions",
    );

    // Bob's authenticated WebSocket receives the Mention Message live.
    const created = await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "message.created" &&
        candidate.payload?.message?.id === root.id,
      "a live message.created event for the mention Message through Caddy",
    );
    assert(created.payload.conversationId === smokeGeneralChannelId, "mention message.created conversationId mismatch");
    assert(
      created.payload.message.mentions?.[0]?.id === bobUserId,
      "live mention message.created did not carry the structured Mention",
    );
    assert(!JSON.stringify(created).includes(bobEmail), "live message.created leaked the Member email");

    // Bob's sidebar and Mentions view show the unread Message and Mention.
    let general = await getConversations();
    assert(
      general.unreadCount === 1 && general.unreadMentionCount === 1,
      `Bob's #general unread counts were ${general.unreadCount}/${general.unreadMentionCount}`,
    );
    let mentions = await getMentions();
    let rootMention = mentions.find((item) => item.messageId === root.id);
    assert(
      rootMention !== undefined &&
        rootMention.unread === true &&
        rootMention.thread === null &&
        rootMention.conversation.channel?.isGeneral === true,
      `root Mention was not listed as unread with #general context: ${JSON.stringify(rootMention)}`,
    );

    // Bob adds and removes a Reaction: viewer-specific counts and who-reacted
    // are correct for both Members, and Bob's socket receives both updates.
    const reactionAdd = await request({
      port: 443,
      path: `/api/messages/${root.id}/reactions`,
      method: "POST",
      ca,
      headers: { ...jsonHeaders, Cookie: bobCookie },
      body: JSON.stringify({ emoji: "🚀" }),
    });
    assert(
      reactionAdd.status === 200,
      `Reaction add through Caddy returned ${reactionAdd.status}: ${reactionAdd.text.slice(0, 300)}`,
    );
    const addedReaction = JSON.parse(reactionAdd.text).message?.reactions?.[0];
    assert(
      addedReaction?.emoji === "🚀" &&
        addedReaction.count === 1 &&
        addedReaction.reactedByMe === true &&
        addedReaction.reactors?.[0]?.id === bobUserId,
      `unexpected Reaction add summary: ${JSON.stringify(addedReaction)}`,
    );
    const reactionAddedEvent = await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "reaction.updated" &&
        candidate.payload?.messageId === root.id &&
        candidate.payload?.message?.reactions?.[0]?.emoji === "🚀",
      "a live reaction.updated event for Bob's Reaction through Caddy",
    );
    assert(
      reactionAddedEvent.payload.message.reactions[0].count === 1 &&
        reactionAddedEvent.payload.message.reactions[0].reactedByMe === true,
      "live reaction.updated was not the viewer-specific Bob summary",
    );
    assert(!JSON.stringify(reactionAddedEvent).includes(bobEmail), "live reaction.updated leaked the Member email");

    const adminMessages = await request({
      port: 443,
      path: `/api/conversations/${smokeGeneralChannelId}/messages`,
      ca,
      headers: { Cookie: adminCookie },
    });
    assert(adminMessages.status === 200, `Admin GET messages through Caddy returned ${adminMessages.status}`);
    const adminRoot = JSON.parse(adminMessages.text).messages?.find((message) => message.id === root.id);
    const adminReaction = adminRoot?.reactions?.[0];
    assert(
      adminReaction?.emoji === "🚀" &&
        adminReaction.count === 1 &&
        adminReaction.reactedByMe === false &&
        adminReaction.reactors?.[0]?.handle === bobHandle,
      `Admin did not see Bob's Reaction as who-reacted: ${JSON.stringify(adminReaction)}`,
    );

    const reactionRemove = await request({
      port: 443,
      path: `/api/messages/${root.id}/reactions/${encodeURIComponent("🚀")}`,
      method: "DELETE",
      ca,
      headers: { Origin: origin, Cookie: bobCookie },
    });
    assert(
      reactionRemove.status === 200,
      `Reaction remove through Caddy returned ${reactionRemove.status}: ${reactionRemove.text.slice(0, 300)}`,
    );
    assert(
      JSON.parse(reactionRemove.text).message?.reactions?.length === 0,
      "Reaction remove did not clear Bob's Reaction",
    );
    await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "reaction.updated" &&
        candidate.payload?.messageId === root.id &&
        candidate.payload?.message?.reactions?.length === 0,
      "a live reaction.updated event for Bob's Reaction removal through Caddy",
    );

    // Bob reads the Conversation: unread and Mention counts clear, the read is
    // pushed to Bob's socket, and the root Mention turns read.
    const readResponse = await request({
      port: 443,
      path: `/api/conversations/${smokeGeneralChannelId}/read`,
      method: "POST",
      ca,
      headers: { ...jsonHeaders, Cookie: bobCookie },
      body: JSON.stringify({}),
    });
    assert(
      readResponse.status === 200,
      `Conversation read through Caddy returned ${readResponse.status}: ${readResponse.text.slice(0, 300)}`,
    );
    const readState = JSON.parse(readResponse.text).readState;
    assert(
      readState?.unreadCount === 0 && readState?.unreadMentionCount === 0,
      `unexpected Conversation read state: ${JSON.stringify(readState)}`,
    );
    const readEvent = await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "read-state.updated" &&
        candidate.payload?.conversationId === smokeGeneralChannelId &&
        candidate.payload?.conversationReadState?.unreadCount === 0 &&
        candidate.payload?.conversationReadState?.unreadMentionCount === 0,
      "a live read-state.updated event for the Conversation read through Caddy",
    );
    assert(
      readEvent.payload.threadReadState === null,
      "Conversation read unexpectedly carried a Thread read state",
    );
    mentions = await getMentions();
    rootMention = mentions.find((item) => item.messageId === root.id);
    assert(rootMention?.unread === false, "root Mention stayed unread after the Conversation was read");

    // An Admin Thread Reply Mention makes Bob a Thread participant: the Reply
    // arrives live with root Thread metadata, Bob's root shows an unread Reply,
    // and reading the Thread clears the Reply Mention and Thread state.
    const replyResponse = await request({
      port: 443,
      path: `/api/conversations/${smokeGeneralChannelId}/threads/${root.id}/replies`,
      method: "POST",
      ca,
      headers: { ...jsonHeaders, Cookie: adminCookie },
      body: JSON.stringify({
        body: `Thread reply for @${bobHandle}`,
        clientMessageId: "smoke-cross-feature-reply-1",
      }),
    });
    assert(
      replyResponse.status === 201,
      `Thread Reply through Caddy returned ${replyResponse.status}: ${replyResponse.text.slice(0, 300)}`,
    );
    const reply = JSON.parse(replyResponse.text).message;
    assert(
      reply.rootMessageId === root.id &&
        reply.mentions?.[0]?.id === bobUserId &&
        reply.mentions?.[0]?.handle === bobHandle,
      "Thread Reply Mention did not resolve to the invited Member",
    );
    const replyEvent = await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "message.created" &&
        candidate.payload?.message?.id === reply.id,
      "a live message.created event for the Thread Reply through Caddy",
    );
    assert(
      replyEvent.payload.rootMessageId === root.id &&
        replyEvent.payload.rootThread?.replyCount === 1 &&
        replyEvent.payload.message.mentions?.[0]?.id === bobUserId,
      "live Thread Reply event did not carry root Thread metadata and the Mention",
    );

    general = await getConversations();
    assert(
      general.unreadCount === 0 && general.unreadMentionCount === 1,
      `unexpected #general counts after the Reply Mention: ${general.unreadCount}/${general.unreadMentionCount}`,
    );
    const bobMessages = await request({
      port: 443,
      path: `/api/conversations/${smokeGeneralChannelId}/messages`,
      ca,
      headers: { Cookie: bobCookie },
    });
    assert(bobMessages.status === 200, `Bob GET messages through Caddy returned ${bobMessages.status}`);
    const bobRoot = JSON.parse(bobMessages.text).messages?.find((message) => message.id === root.id);
    assert(
      bobRoot?.threadParticipant === true &&
        bobRoot.unreadReplyCount === 1 &&
        bobRoot.thread?.replyCount === 1,
      `Bob's root did not show Thread participation/unread Reply: ${JSON.stringify({
        threadParticipant: bobRoot?.threadParticipant,
        unreadReplyCount: bobRoot?.unreadReplyCount,
        thread: bobRoot?.thread,
      })}`,
    );
    mentions = await getMentions();
    const replyMention = mentions.find((item) => item.messageId === reply.id);
    assert(
      replyMention !== undefined &&
        replyMention.unread === true &&
        replyMention.thread?.rootMessageId === root.id &&
        replyMention.conversation.channel?.isGeneral === true,
      `Reply Mention was not listed as unread with Thread context: ${JSON.stringify(replyMention)}`,
    );

    const threadReadResponse = await request({
      port: 443,
      path: `/api/conversations/${smokeGeneralChannelId}/threads/${root.id}/read`,
      method: "POST",
      ca,
      headers: { ...jsonHeaders, Cookie: bobCookie },
      body: JSON.stringify({}),
    });
    assert(
      threadReadResponse.status === 200,
      `Thread read through Caddy returned ${threadReadResponse.status}: ${threadReadResponse.text.slice(0, 300)}`,
    );
    const threadState = JSON.parse(threadReadResponse.text).threadState;
    assert(
      threadState?.participant === true &&
        threadState?.unreadReplyCount === 0 &&
        threadState?.unreadMentionCount === 0,
      `unexpected Thread read state: ${JSON.stringify(threadState)}`,
    );
    await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "read-state.updated" &&
        candidate.payload?.threadReadState?.rootMessageId === root.id &&
        candidate.payload?.threadReadState?.unreadReplyCount === 0 &&
        candidate.payload?.threadReadState?.unreadMentionCount === 0,
      "a live read-state.updated event for the Thread read through Caddy",
    );
    mentions = await getMentions();
    assert(
      mentions.every((item) => item.unread === false),
      "Mentions remained unread after reading the Conversation and Thread",
    );

    // Privacy boundary through Caddy: a private Channel is absent from Bob's
    // directory and its Messages are not readable by the non-member.
    const privateCreate = await request({
      port: 443,
      path: "/api/channels",
      method: "POST",
      ca,
      headers: { ...jsonHeaders, Cookie: adminCookie },
      body: JSON.stringify({ slug: "smoke-private", visibility: "private" }),
    });
    assert(
      privateCreate.status === 201,
      `private Channel creation through Caddy returned ${privateCreate.status}: ${privateCreate.text.slice(0, 300)}`,
    );
    const privateChannel = JSON.parse(privateCreate.text).channel;
    const privateMessage = await request({
      port: 443,
      path: `/api/conversations/${privateChannel.id}/messages`,
      method: "POST",
      ca,
      headers: { ...jsonHeaders, Cookie: adminCookie },
      body: JSON.stringify({
        body: "Private smoke canary for non-members",
        clientMessageId: "smoke-private-message-1",
      }),
    });
    assert(
      privateMessage.status === 201,
      `private Channel Message send through Caddy returned ${privateMessage.status}`,
    );
    const bobDirectory = await request({
      port: 443,
      path: "/api/channels",
      ca,
      headers: { Cookie: bobCookie },
    });
    assert(bobDirectory.status === 200, `Bob GET /api/channels through Caddy returned ${bobDirectory.status}`);
    assert(!bobDirectory.text.includes("smoke-private"), "private Channel leaked into Bob's directory");
    const bobPrivateRead = await request({
      port: 443,
      path: `/api/conversations/${privateChannel.id}/messages`,
      ca,
      headers: { Cookie: bobCookie },
    });
    assert(
      bobPrivateRead.status === 404 && !bobPrivateRead.text.includes("Private smoke canary"),
      `private Channel Messages leaked to a non-member through Caddy: ${bobPrivateRead.status} ${bobPrivateRead.text.slice(0, 200)}`,
    );
  } finally {
    await closeWebSocket(bobRealtime.socket);
  }

  return `invite + second-Member acceptance, Markdown/mention source + structured Mention, live message.created/reaction.updated/read-state.updated (Conversation + Thread), Reaction add/remove counts/who-reacted, Mention unread/read clearing, and private-Channel non-member isolation through Caddy`;
}

async function checkCaddyAccessLogs() {
  const streams = await poll(
    async () => {
      const candidate = serviceLogStreams("caddy");
      if (!candidate.stdout.includes("http.log.access")) {
        return undefined;
      }
      return candidate;
    },
    "Caddy HTTP access log entries",
    15_000,
    250,
  );

  const parsed = parseJsonLines(streams.stdout);
  for (const { json, line } of parsed) {
    assert(json !== null, `Caddy emitted a non-JSON log line: ${line.slice(0, 200)}`);
  }
  // Caddy runtime/error logs go to stderr and are JSON as well. They must not
  // carry request headers or response headers (which can contain cookies).
  const runtimeLogs = parseJsonLines(streams.stderr);
  for (const { json, line } of runtimeLogs) {
    assert(json !== null, `Caddy emitted a non-JSON runtime log line: ${line.slice(0, 200)}`);
    if (json.request !== undefined) {
      assert(json.request.headers === undefined, "Caddy runtime log leaked request headers");
    }
    assert(json.resp_headers === undefined, "Caddy runtime log leaked response headers");
  }
  const accessLogs = parsed.map(({ json }) => json).filter((entry) => String(entry.logger ?? "").startsWith("http.log.access"));
  assert(accessLogs.length > 0, "Caddy did not emit any http.log.access JSON entries");

  const findAccess = (method, uri, status) =>
    accessLogs.find(
      (entry) =>
        entry.request?.method === method &&
        entry.request?.uri === uri &&
        entry.status === status,
    );

  const healthEntry = findAccess("GET", "/api/health", 200);
  assert(healthEntry !== undefined, "Caddy access log has no GET /api/health 200 entry");
  assert(typeof healthEntry.request?.tls === "object" && healthEntry.request.tls !== null, "Caddy access log entry has no TLS metadata");
  assert(typeof healthEntry.duration === "number", "Caddy access log entry has no duration");
  assert(findAccess("GET", "/", 200) !== undefined, "Caddy access log has no GET / 200 entry");
  assert(
    accessLogs.some((entry) => entry.request?.method === "GET" && String(entry.request?.uri ?? "").startsWith("/assets/") && entry.status === 200),
    "Caddy access log has no hashed asset 200 entry",
  );
  assert(findAccess("GET", "/api/does-not-exist", 404) !== undefined, "Caddy access log has no API 404 entry");
  assert(findAccess("POST", "/api/health", 405) !== undefined, "Caddy access log has no POST /api/health 405 entry");
  assert(findAccess("GET", "/ws", 401) !== undefined, "Caddy access log has no /ws 401 entry");
  assert(findAccess("GET", "/ws", 403) !== undefined, "Caddy access log has no /ws 403 entry");
  assert(findAccess("GET", "/ws", 101) !== undefined, "Caddy access log has no /ws 101 entry");
  assert(
    findAccess("POST", "/api/attachments", 201) !== undefined,
    "Caddy access log has no POST /api/attachments 201 entry",
  );
  assert(
    accessLogs.some(
      (entry) =>
        entry.request?.method === "GET" &&
        String(entry.request?.uri ?? "").startsWith("/api/attachments/att_") &&
        entry.status === 200,
    ),
    "Caddy access log has no Attachment download 200 entry",
  );

  for (const entry of accessLogs) {
    assert(entry.request?.headers === undefined, "Caddy access log leaked request headers");
    assert(entry.resp_headers === undefined, "Caddy access log leaked response headers");
  }
  for (const canary of Object.values(CANARIES)) {
    assert(!streams.combined.includes(canary), `Caddy logs leaked canary ${canary}`);
  }
  assert(!streams.combined.includes("Set-Cookie"), "Caddy logs mention Set-Cookie");

  return `${accessLogs.length} JSON access entries on stdout + ${runtimeLogs.length} JSON runtime entries on stderr; TLS metadata, statuses, duration present; request/response headers stripped; no canaries`;
}

async function checkAppLogsAndActiveHealthChecks() {
  const streams = await poll(
    async () => {
      const candidate = serviceLogStreams("workerd");
      return candidate.stdout.includes('"event":"request"') ? candidate : undefined;
    },
    "workerd application JSON logs",
    15_000,
    250,
  );

  // Application logs are JSON lines on stdout.
  const parsed = parseJsonLines(streams.stdout);
  for (const { json, line } of parsed) {
    assert(
      json !== null && typeof json === "object" && typeof json.event === "string" && typeof json.ts === "string",
      `workerd stdout carried a non-application log line: ${line.slice(0, 200)}`,
    );
  }
  const appEvents = [];
  for (const entry of parsed) {
    appEvents.push(entry.json);
  }
  // workerd's own runtime logs remain plain text on stderr.
  const plainLines = streams.stderr.split(/\r?\n/).filter((line) => line.trim().length > 0);
  assert(
    plainLines.some((line) => line.startsWith("Listening on ")),
    `workerd plain-text runtime logs not found on stderr: ${JSON.stringify(plainLines.slice(0, 5))}`,
  );
  assert(
    !streams.stderr.includes('"event":"request"'),
    "application request logs were written to stderr instead of stdout",
  );
  assert(appEvents.length > 0, "no JSON application log events found in workerd logs");
  for (const event of appEvents) {
    assert(!Number.isNaN(Date.parse(event.ts)), `application log has invalid ts: ${JSON.stringify(event.ts)}`);
    assert(["info", "warn", "error"].includes(event.level), `application log has invalid level: ${JSON.stringify(event.level)}`);
  }

  const health = appEvents.find((event) => isRequestEvent(event) && event.method === "GET" && event.path === "/api/health" && event.status === 200);
  assert(health !== undefined, "no JSON request log for GET /api/health 200");
  assert(health.level === "info" && health.msg === "request completed" && typeof health.durationMs === "number", `unexpected health log event: ${JSON.stringify(health)}`);
  const notFound = appEvents.find((event) => isRequestEvent(event) && event.path === "/api/does-not-exist");
  assert(notFound !== undefined && notFound.status === 404 && notFound.level === "warn", `unexpected 404 log event: ${JSON.stringify(notFound)}`);
  const post = appEvents.find((event) => isRequestEvent(event) && event.method === "POST" && event.path === "/api/health");
  assert(post !== undefined && post.status === 405 && post.level === "warn", `unexpected POST log event: ${JSON.stringify(post)}`);
  assert(
    appEvents.some((event) => isRequestEvent(event) && event.path === "/ws" && event.status === 401),
    "no JSON request log for /ws 401",
  );
  assert(
    appEvents.some((event) => isRequestEvent(event) && event.path === "/ws" && event.status === 403),
    "no JSON request log for /ws 403",
  );
  assert(
    appEvents.some((event) => isRequestEvent(event) && event.path === "/ws" && event.status === 101),
    "no JSON request log for /ws 101",
  );
  assert(
    appEvents.some((event) => isRequestEvent(event) && event.path.startsWith("/assets/") && event.status === 200),
    "no JSON request log for hashed asset 200",
  );
  assert(
    appEvents.some(
      (event) => isRequestEvent(event) && event.method === "POST" && event.path === "/api/attachments" && event.status === 201,
    ),
    "no JSON request log for Attachment upload 201",
  );
  assert(
    appEvents.some(
      (event) =>
        isRequestEvent(event) &&
        event.method === "GET" &&
        String(event.path ?? "").startsWith("/api/attachments/att_") &&
        event.status === 200,
    ),
    "no JSON request log for Attachment download 200",
  );
  for (const event of appEvents) {
    if (typeof event.path === "string") {
      assert(!event.path.includes("?"), `application log path contains a query string: ${event.path}`);
    }
  }
  for (const canary of Object.values(CANARIES)) {
    assert(!streams.combined.includes(canary), `workerd logs leaked canary ${canary}`);
  }

  // Caddy's active health checker hits /api/health on its interval without any
  // client traffic. Take a fresh baseline, wait for two new health events, and
  // check that the interval matches the configured 5s.
  const baseline = parseJsonLines(serviceLogStreams("workerd").stdout);
  const baselineHealthEvents = baseline
    .map(({ json }) => json)
    .filter((event) => isRequestEvent(event) && event.method === "GET" && event.path === "/api/health" && event.status === 200);
  const baselineCount = baselineHealthEvents.length;
  const newHealthEvents = await poll(
    async () => {
      const current = parseJsonLines(serviceLogStreams("workerd").stdout);
      const events = current
        .map(({ json }) => json)
        .filter((event) => isRequestEvent(event) && event.method === "GET" && event.path === "/api/health" && event.status === 200);
      if (events.length >= baselineCount + 2) {
        return events.slice(baselineCount, baselineCount + 2);
      }
      return undefined;
    },
    "two Caddy active health checks against /api/health without client traffic",
    16_000,
    500,
  );
  const gapMs = Date.parse(newHealthEvents[1].ts) - Date.parse(newHealthEvents[0].ts);
  assert(
    gapMs >= 2_500 && gapMs <= 9_000,
    `Caddy active health check interval was ${gapMs}ms (expected about 5s)`,
  );

  return `JSON request events on stdout (health, 404 warn, 405 warn, assets, /ws 401/403/101), plain-text workerd "Listening on" on stderr, no canaries; Caddy active health checks observed with ${gapMs}ms spacing`;
}

async function copyDataDir(destination) {
  const id = containerId("workerd");
  mkdirSync(destination, { recursive: true });
  run("docker", ["cp", `${id}:/data/.`, destination]);
  return collectFiles(destination);
}

async function checkHealthFailoverAndDataPersistence() {
  const beforeFiles = await copyDataDir(path.join(tmpDir, "data-before"));
  const beforeSqlite = beforeFiles.filter((file) => file.includes("team-chat-Workspace/") && file.endsWith(".sqlite"));
  assert(beforeSqlite.length > 0, `no Workspace SQLite files found in /data before restart: ${JSON.stringify(beforeFiles)}`);
  const beforeR2 = beforeFiles.filter((file) => file.startsWith("r2/") && !file.endsWith("/"));
  assert(beforeR2.length > 0, `no local R2 Attachment objects found in /data before restart: ${JSON.stringify(beforeFiles)}`);

  const workerdId = containerId("workerd");
  const stopStartedAt = Date.now();
  compose("stop", "workerd");
  const stopElapsedMs = Date.now() - stopStartedAt;
  const stopped = inspectContainer(workerdId);
  assert(stopped.State.Status === "exited", `workerd did not stop cleanly: ${stopped.State.Status}`);
  assert(stopped.State.ExitCode === 0, `workerd exited with code ${String(stopped.State.ExitCode)} after SIGTERM`);
  assert(stopElapsedMs < 30_000, `workerd graceful stop took ${stopElapsedMs}ms`);

  // Once Caddy's active health check fails, it stops routing to workerd.
  const unavailable = await poll(
    async () => {
      const response = await request({ port: 443, path: "/api/health", ca: readFileSync(rootCaFile, "utf8") });
      return response.status === 503 ? response : undefined;
    },
    "Caddy to return 503 after its active health check marks workerd unhealthy",
    15_000,
    500,
  );
  assert(unavailable.status === 503, "Caddy did not fail closed while workerd was stopped");

  const caddyAccessEntries = (text) =>
    parseJsonLines(text)
      .map(({ json }) => json)
      .filter((entry) => entry !== null && String(entry.logger ?? "").startsWith("http.log.access"));
  await poll(
    async () =>
      caddyAccessEntries(serviceLogStreams("caddy").stdout).some(
        (entry) => entry.request?.uri === "/api/health" && entry.status === 503,
      ),
    "Caddy access logs to record the 503 during the outage",
    5_000,
    100,
  );

  // Restart workerd on the same container/data volume; health checks recover.
  compose("start", "workerd");
  await poll(
    async () => {
      const response = await request({ port: 443, path: "/api/health", ca: readFileSync(rootCaFile, "utf8") });
      return response.status === 200;
    },
    "Caddy health checks and HTTPS /api/health to recover after workerd restart",
    15_000,
    500,
  );

  const afterFiles = await copyDataDir(path.join(tmpDir, "data-after"));
  const afterSqlite = afterFiles.filter((file) => file.includes("team-chat-Workspace/") && file.endsWith(".sqlite"));
  for (const file of beforeSqlite) {
    assert(afterFiles.includes(file), `Workspace file ${file} did not survive the restart (after: ${JSON.stringify(afterSqlite)})`);
  }
  const afterR2 = afterFiles.filter((file) => file.startsWith("r2/") && !file.endsWith("/"));
  for (const file of beforeR2) {
    assert(afterFiles.includes(file), `local R2 Attachment file ${file} did not survive the restart`);
  }

  // The Attachment uploaded before the restart still streams from local R2 with
  // its SQLite metadata intact after workerd recovers.
  assert(smokeAttachment !== undefined, "Attachment smoke state is missing before the restart check");
  const attachmentAfterRestart = await request({
    port: 443,
    path: `/api/attachments/${smokeAttachment.id}`,
    ca: readFileSync(rootCaFile, "utf8"),
    headers: { Cookie: smokeSessionCookie },
  });
  assert(
    attachmentAfterRestart.status === 200,
    `Attachment download after workerd restart returned ${attachmentAfterRestart.status}`,
  );
  assert(
    attachmentAfterRestart.rawBody.equals(smokeAttachment.bytes),
    "Attachment bytes changed or were lost across a workerd restart",
  );

  await poll(
    async () => {
      const entries = caddyAccessEntries(serviceLogStreams("caddy").stdout);
      const downIndex = entries.findIndex(
        (entry) => entry.request?.uri === "/api/health" && entry.status === 503,
      );
      return entries.some(
        (entry, index) =>
          index > downIndex && entry.request?.uri === "/api/health" && entry.status === 200,
      );
    },
    "Caddy access logs to show a 200 recovery after the 503 outage",
    5_000,
    100,
  );
  // Error/runtime logs produced during the outage must stay JSON and must not
  // leak request headers (the Caddyfile filter applies to both log streams).
  const caddyAfter = serviceLogStreams("caddy");
  for (const { json, line } of parseJsonLines(caddyAfter.stderr)) {
    assert(json !== null, `Caddy emitted a non-JSON runtime log line during failover: ${line.slice(0, 200)}`);
    if (json.request !== undefined) {
      assert(json.request.headers === undefined, "Caddy outage logs leaked request headers");
    }
    assert(json.resp_headers === undefined, "Caddy outage logs leaked response headers");
  }
  for (const canary of Object.values(CANARIES)) {
    assert(!caddyAfter.combined.includes(canary), `Caddy logs leaked canary ${canary} during failover`);
  }

  return `graceful SIGTERM exit 0 in ${stopElapsedMs}ms; Caddy returned 503 while down and recovered to 200; ${afterSqlite.length} Workspace SQLite files and ${afterR2.length} local R2 files persisted in /data volume across restart; seeded Attachment still streamed after restart`;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function captureLogsOnFailure() {
  for (const service of ["workerd", "caddy"]) {
    try {
      const logs = serviceLogStreams(service).combined;
      console.error(`\n--- ${service} logs (tail) ---\n${logs.slice(-8000)}`);
    } catch {
      // Container may not exist yet.
    }
  }
}

async function cleanup() {
  if (keepStack) {
    console.log(`SMOKE_KEEP=1: leaving stack project ${projectName} running.`);
    console.log(`  env file: ${localEnvFile}`);
    console.log(`  Caddy root CA: ${rootCaFile}`);
    console.log(`  Tear down with: TEAM_CHAT_ENV_FILE=${localEnvFile} docker compose -p ${projectName} -f ${COMPOSE_FILE} down -v`);
    return;
  }
  try {
    compose("down", "-v", "--remove-orphans", "--timeout", "30");
  } catch (error) {
    console.error(`Warning: cleanup failed: ${ops.formatError(error)}`);
  }
  const containers = ops.listComposeContainers(projectName).join("\n");
  const volumes = run(
    "docker",
    ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
    { allowFailure: true },
  ).stdout.trim();
  const networks = run(
    "docker",
    ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
    { allowFailure: true },
  ).stdout.trim();
  rmSync(tmpDir, { recursive: true, force: true });
  if (containers !== "" || volumes !== "" || networks !== "") {
    throw new Error(
      `Smoke cleanup left resources behind: containers=${containers} volumes=${volumes} networks=${networks}`,
    );
  }
}

async function main() {
  writeFileSync(
    localEnvFile,
    [
      "# Generated by scripts/smoke-production.mjs for a local Caddy internal-CA run.",
      "APP_URL=https://localhost",
      "ENVIRONMENT=production",
      "TRUST_PROXY_CLIENT_IP=true",
      "TEAM_CHAT_DOMAIN=localhost",
      "TEAM_CHAT_ACME_EMAIL=ops@localhost.test",
      "",
    ].join("\n"),
    "utf8",
  );
  // workerd runs as UID 65532 and must be able to read the mounted env file.
  chmodSync(localEnvFile, 0o644);

  console.log(`Production stack smoke (project ${projectName})`);
  const checks = [];
  try {
    console.log("Building production image...");
    compose("build");
    console.log("Starting workerd and Caddy on loopback ports 80/443 with Caddy's internal CA...");
    compose("up", "-d", "--no-build", "--remove-orphans");
    console.log("Waiting for HTTPS health through Caddy...");
    const ca = await waitForStackReady();

    checks.push(["production image", () => checkProductionImage()]);
    checks.push(["compose configuration", () => checkComposeConfiguration()]);
    checks.push(["container hardening", () => checkContainerHardening()]);
    checks.push(["TLS and ingress", () => checkTlsAndIngress(ca)]);
    checks.push(["authenticated realtime through Caddy", () => checkRealtimeThroughCaddy(ca)]);
    checks.push(["Attachment upload/download through Caddy", () => checkAttachmentsThroughCaddy(ca)]);
    checks.push(["cross-feature chat through Caddy", () => checkCrossFeatureChatThroughCaddy(ca)]);
    checks.push(["Caddy JSON access logs", () => checkCaddyAccessLogs()]);
    checks.push(["application logs and active health checks", () => checkAppLogsAndActiveHealthChecks()]);
    checks.push(["health failover, recovery, data persistence", () => checkHealthFailoverAndDataPersistence()]);

    const results = [];
    for (const [name, runCheck] of checks) {
      const detail = await runCheck();
      results.push(`  ok  ${name}: ${detail}`);
      console.log(`  ok  ${name}: ${detail}`);
    }
    console.log("Production stack smoke passed.");
    return results;
  } catch (error) {
    console.error(`\nProduction stack smoke failed: ${ops.formatError(error)}`);
    await captureLogsOnFailure();
    process.exitCode = 1;
    return [];
  } finally {
    try {
      await cleanup();
    } catch (cleanupError) {
      console.error(ops.formatError(cleanupError));
      process.exitCode = 1;
    }
  }
}

await main();
