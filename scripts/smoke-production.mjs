#!/usr/bin/env node
// Production-like smoke for the self-hosted Confab stack (compose.yaml).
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
//   - User Avatar upload/download through Caddy: real PNG Avatar upload,
//     authenticated Member fetch (200, exact bytes, immutable private cache,
//     nosniff, sandbox CSP), unauthenticated 401, and persistence across restart
//   - v0.2 daily-driver features through Caddy: FTS5 Search (Message body,
//     Attachment filename, Tombstone exclusion, private-Channel isolation),
//     Channel topic update, Conversation Pin persistence, Notification
//     preference persistence, live presence.snapshot / pin.updated /
//     notification-preference.updated events, and post-restart persistence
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

import { createHarnessProject, scrubComposeEnvironment } from "./lib/harness-project.mjs";
import { hasContainerLimits, validateComposeConfig } from "./lib/compose.mjs";
import * as ops from "./lib/ops.mjs";
import {
  AVATAR_CACHE_CONTROL,
  SANDBOX_CONTENT_SECURITY_POLICY,
  StackClient,
  assertAvatarDownloadResponse,
  makeAvatarPng,
  waitForSetupToken,
} from "./lib/stack-client.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
/** The token the smoke's production.env holds the hash of. */
const BACKUP_STATUS_TOKEN = crypto.randomBytes(32).toString("hex");
const BACKUP_STATUS_PATH = "/api/internal/backup-status";
const EXPECTED_HSTS = "max-age=31536000; includeSubDomains";
const EXPECTED_PERMISSIONS_POLICY =
  "camera=(), geolocation=(), microphone=(self), payment=(), usb=()";
const EXPECTED_SPA_CSP =
  `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' wss://${LOCAL_HOST}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`;
const EXPECTED_ATTACHMENT_CSP = SANDBOX_CONTENT_SECURITY_POLICY;

// State captured by earlier checks and re-verified after the workerd restart.
let smokeAdminClient;
let smokeBobClient;
let smokeGeneralChannelId;
let smokeAttachment;
let smokeAvatar;
let smokeV02State;

const projectName = process.env.SMOKE_PROJECT ?? `confab-smoke-${Date.now().toString(36)}-${process.pid}`;
const keepStack = process.env.SMOKE_KEEP === "1";
const tmpDir = mkdtempSync(path.join(tmpdir(), "confab-production-smoke-"));
const localEnvFile = path.join(tmpDir, "production.env");
const rootCaFile = path.join(tmpDir, "caddy-root-ca.crt");

// Compose runs from a project directory of the smoke's own, never the
// checkout, so a developer's .env, compose.override.yaml, or exported
// COMPOSE_FILE cannot change what starts (scripts/lib/harness-project.mjs).
scrubComposeEnvironment();
const smokeProject = createHarnessProject({
  sourceRoot: PROJECT_ROOT,
  projectDir: path.join(tmpDir, "project"),
  projectName,
  files: ["compose.yaml", "docker/Caddyfile"],
  envFile: localEnvFile,
});

const composeConfig = {
  composeFile: smokeProject.composeFile,
  envFile: localEnvFile,
};

const composeEnv = {
  CONFAB_ENV_FILE: localEnvFile,
  CONFAB_HTTP_BIND: "127.0.0.1",
  CONFAB_HTTPS_BIND: "127.0.0.1",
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
  return ops.runCompose(composeConfig, projectName, args, { env: composeEnv });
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

function createCaddyClient(ca, options = {}) {
  return new StackClient({
    baseUrl: `https://${LOCAL_HOST}`,
    connectHost: "127.0.0.1",
    connectPort: 443,
    ca,
    servername: LOCAL_HOST,
    timeoutMs: 15_000,
    ...options,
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
        const response = await createCaddyClient(candidate).get("/api/health", { timeoutMs: 3_000 });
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
  for (const flag of ["serve", "/app/wrangler.jsonc", "--experimental", "--data-dir=/data", "--env-file=/etc/confab/production.env"]) {
    assert(args.includes(flag), `runtime image command is missing ${flag}: ${JSON.stringify(args)}`);
  }
  assert(
    image.Config.Labels?.[ops.WORKERD_VERSION_LABEL] === ops.PINNED_IMAGES.workerdVersion,
    `runtime image label ${ops.WORKERD_VERSION_LABEL} is not ${ops.PINNED_IMAGES.workerdVersion}`,
  );

  const version = run("docker", ["run", "--rm", "--entrypoint", "/usr/local/bin/workerd", IMAGE, "--version"]);
  assert(
    version.stdout.includes("2026-12-17") || version.stdout.includes("1.20261217.1"),
    `workerd --version did not report the pinned 1.20261217.1 build: ${version.stdout.trim()}`,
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

  const envMount = (workerd.volumes ?? []).find((mount) => mount.target === "/etc/confab/production.env");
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
  // The rules a restore applies cover accounts, capabilities, limits, and pinned images (rule S14).
  const validation = validateComposeConfig(config, { mode: "rendered" });
  assert(hasContainerLimits(config) && validation.ok, `compose.yaml breaks the container rules:\n${validation.problems.join("\n")}`);
  assert(
    // Rendered output folds any env_file into environment, so this key list is the whole check.
    Object.keys(caddy.environment ?? {}).sort().join(",") === "CONFAB_ACME_EMAIL,CONFAB_DOMAIN",
    `caddy must receive only CONFAB_DOMAIN and CONFAB_ACME_EMAIL; found ${JSON.stringify(Object.keys(caddy.environment ?? {}))}`,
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
  const envMount = (workerd.Mounts ?? []).find((mount) => mount.Destination === "/etc/confab/production.env");
  assert(envMount !== undefined, "workerd env file mount is missing");
  assert(envMount.RW === false && envMount.Type === "bind", "workerd env file mount is not read-only");

  assert(caddy.State.Status === "running", `caddy status is ${caddy.State.Status}`);
  assert(caddy.Config.Image === CADDY_IMAGE || caddy.Image.includes("caddy"), `caddy image was ${caddy.Config.Image}`);
  assert(caddy.HostConfig.ReadonlyRootfs === true, "caddy container rootfs is not read-only");
  assert(hasCapability(caddy.HostConfig.CapDrop, "ALL"), "caddy CapDrop is not ALL");
  assert(!caddy.HostConfig.CapAdd || caddy.HostConfig.CapAdd.length === 0, `caddy CapAdd was ${JSON.stringify(caddy.HostConfig.CapAdd)}`);
  assert(caddy.Config.User === "65533:65533", `caddy container user was ${JSON.stringify(caddy.Config.User)}`);
  // What the kernel says of the running process, not what Docker was asked for.
  const caddyStatus = run("docker", ["exec", caddyId, "cat", "/proc/1/status"]).stdout;
  for (const line of [/^Uid:\t65533\t65533\t65533\t65533$/m, /^CapPrm:\t0+$/m, /^CapEff:\t0+$/m, /^CapBnd:\t0+$/m, /^NoNewPrivs:\t1$/m]) {
    assert(line.test(caddyStatus), `caddy's process does not match ${line}:\n${caddyStatus}`);
  }
  for (const [name, container] of Object.entries({ workerd, caddy })) {
    assert(container.HostConfig.Memory > 0, `${name} has no memory limit`);
    assert(container.HostConfig.PidsLimit > 0, `${name} has no process limit`);
  }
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
    path.resolve(String(caddyfileMount.Source)) === path.resolve(smokeProject.projectDir, "docker", "Caddyfile"),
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
    'const fs=require("node:fs");for(const p of ["/data","/data/confab-Workspace"]){const s=fs.statSync(p);console.log(s.uid+":"+s.gid+" "+p)}',
  ]);
  assert(
    stat.stdout.includes("65532:65532 /data"),
    `data volume ownership was ${JSON.stringify(stat.stdout.trim())}`,
  );
  assert(
    stat.stdout.includes("65532:65532 /data/confab-Workspace"),
    `Workspace state ownership was ${JSON.stringify(stat.stdout.trim())}`,
  );

  return `workerd uid 65532, read-only rootfs, cap_drop ALL, no host ports, only ${backendNetworkName}; caddy read-only, uid 65533 with no capabilities, both with memory and process limits, loopback 80/443; volume ${dataMount.Name} owned by 65532`;
}

async function checkTlsAndIngress(ca) {
  const client = createCaddyClient(ca);

  // TLS with Caddy's internal CA for localhost.
  const health = await client.get("/api/health", {
    headers: { Accept: "application/json" },
  });
  assert(health.status === 200, `HTTPS /api/health returned ${health.status}`);
  assert(health.tls?.authorized === true, "TLS certificate was not authorized by the extracted Caddy root CA");
  assert(
    typeof health.tls.protocol === "string" && health.tls.protocol.startsWith("TLSv1."),
    `unexpected TLS protocol ${JSON.stringify(health.tls?.protocol)}`,
  );
  const issuer = health.tls.cert?.issuer?.CN ?? "";
  assert(/caddy/i.test(issuer), `TLS certificate issuer was not Caddy's internal CA: ${JSON.stringify(issuer)}`);
  const healthBody = health.json();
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
  const redirect = await client.get("/api/health", { scheme: "http", port: 80 });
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
  const index = await client.get("/");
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
  const fallback = await client.get("/channels/general/threads/42");
  assert(fallback.status === 200 && fallback.text === index.text, "SPA fallback did not return index.html");
  assertCaddySecurityHeaders(fallback, "HTTPS SPA fallback", { expectSpaCsp: true });

  // Hashed assets: immutable caching and compression through Caddy.
  const scriptPath = /<script[^>]+src="([^"]+\.js)"/.exec(index.text)?.[1];
  assert(scriptPath !== undefined && /^\/assets\/.+\.js$/.test(scriptPath), `could not find hashed SPA script in index: ${index.text}`);
  const identity = await client.get(scriptPath);
  assert(identity.status === 200, `hashed asset ${scriptPath} returned ${identity.status}`);
  assert(String(identity.headers["content-type"] ?? "").includes("javascript"), "hashed asset is not JavaScript");
  assert(
    identity.headers["cache-control"] === "public, max-age=31536000, immutable",
    `hashed asset cache-control was ${JSON.stringify(identity.headers["cache-control"])}`,
  );
  assertCaddySecurityHeaders(identity, `HTTPS ${scriptPath}`);
  assert(identity.rawBody.length > 1_000, "hashed asset body is unexpectedly small");
  assert(identity.headers["content-encoding"] === undefined, "identity request unexpectedly compressed");

  const gzip = await client.get(scriptPath, {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert(gzip.status === 200, `gzip asset request returned ${gzip.status}`);
  assert(gzip.headers["content-encoding"] === "gzip", `gzip response had content-encoding ${JSON.stringify(gzip.headers["content-encoding"])}`);
  assert(String(gzip.headers.vary ?? "").toLowerCase().includes("accept-encoding"), "compressed response is missing Vary: Accept-Encoding");
  assert(decodeBody(gzip).equals(identity.rawBody), "gzip-decoded asset does not match the identity response");
  assert(gzip.rawBody.length < identity.rawBody.length, "gzip response was not smaller than identity");

  const zstd = await client.get(scriptPath, {
    headers: { "Accept-Encoding": "zstd, gzip" },
  });
  assert(zstd.status === 200, `zstd asset request returned ${zstd.status}`);
  assert(zstd.headers["content-encoding"] === "zstd", `zstd response had content-encoding ${JSON.stringify(zstd.headers["content-encoding"])}`);
  assert(decodeBody(zstd).equals(identity.rawBody), "zstd-decoded asset does not match the identity response");

  // Worker-first API (never SPA HTML) and missing hashed asset 404 through Caddy.
  const notFound = await client.get("/api/does-not-exist");
  assert(notFound.status === 404, `GET /api/does-not-exist returned ${notFound.status}`);
  assert(String(notFound.headers["content-type"] ?? "").includes("application/json"), "unknown API route did not return JSON");
  assert(
    JSON.stringify(notFound.json()) === JSON.stringify({ error: { code: "not_found", message: "Not found" } }),
    `unexpected API 404 body: ${notFound.text}`,
  );
  assertCaddySecurityHeaders(notFound, "HTTPS /api/does-not-exist");

  // Edge IP-header overwrite: sending distinct spoofed X-Confab-Client-Ip
  // values from the same client must NOT bypass per-IP rate limiting because
  // Caddy overwrites X-Confab-Client-Ip with {client_ip}.
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const inspect = await client.post("/api/invites/inspect", {
      headers: { "X-Confab-Client-Ip": `203.0.113.${attempt}` },
      json: { token: "inv_smoke-spoof-ip-check-token" },
    });
    assert(
      inspect.status === 404,
      `spoofed-IP invite inspect attempt ${attempt} returned ${inspect.status} (expected 404): ${inspect.text.slice(0, 200)}`,
    );
  }
  const throttled = await client.post("/api/invites/inspect", {
    headers: { "X-Confab-Client-Ip": "203.0.113.11" },
    json: { token: "inv_smoke-spoof-ip-check-token" },
  });
  assert(
    throttled.status === 429 && throttled.json().error?.code === "rate_limited",
    `spoofed X-Confab-Client-Ip bypassed per-IP rate limit through Caddy: ${throttled.status} ${throttled.text.slice(0, 200)}`,
  );
  assert(
    Number(throttled.headers["retry-after"]) > 0,
    `429 invite inspect missing Retry-After header: ${JSON.stringify(throttled.headers["retry-after"])}`,
  );
  const missingAsset = await client.get("/assets/missing-00000000.js");
  assert(missingAsset.status === 404, `missing hashed asset returned ${missingAsset.status}`);
  assert(!String(missingAsset.headers["content-type"] ?? "").includes("text/html"), "missing asset fell through to SPA HTML");

  // WebSocket upgrades are proxied to workerd: an unauthenticated same-origin
  // upgrade is rejected with the app's structured 401, and a foreign Origin is
  // rejected with 403 before any upgrade. Authenticated WS traffic is verified
  // in the next check.
  const wsKey = crypto.randomBytes(16).toString("base64");
  const unauthenticatedWs = await client.get("/ws", {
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
    unauthenticatedWs.json().error?.code === "unauthenticated",
    `unexpected /ws 401 body through Caddy: ${unauthenticatedWs.text}`,
  );
  const foreignOriginWs = await client.get("/ws", {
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
    foreignOriginWs.json().error?.code === "origin_not_allowed",
    `unexpected /ws 403 body through Caddy: ${foreignOriginWs.text}`,
  );

  // Sensitive values that must never reach logs (headers/body).
  const canaryGet = await client.get("/api/health", {
    headers: {
      Cookie: `session=${CANARIES.cookie}`,
      Authorization: `Bearer ${CANARIES.authorization}`,
    },
  });
  assert(canaryGet.status === 200, `canary GET /api/health returned ${canaryGet.status}`);
  const canaryPost = await client.post("/api/health", {
    headers: {
      Cookie: `session=${CANARIES.cookie}`,
      Authorization: `Bearer ${CANARIES.authorization}`,
    },
    json: {
      password: CANARIES.body,
      token: CANARIES.body,
      message: CANARIES.body,
      attachment: CANARIES.body,
    },
  });
  assert(canaryPost.status === 405, `canary POST /api/health returned ${canaryPost.status}`);

  return `TLS internal CA (${health.tls.protocol}, issuer "${issuer}"), HTTP 308->HTTPS, Caddy security headers (HSTS, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy, SPA CSP), spoofed X-Confab-Client-Ip overwritten at edge (429 on 11th inspect), SPA + fallback, gzip+zstd assets, Worker-first API 404, /ws rejects unauthenticated 401 and foreign Origin 403 through Caddy, canaries sent`;
}

async function checkRealtimeThroughCaddy(ca) {
  // Complete first-run setup through Caddy using the token from startup logs.
  const adminClient = createCaddyClient(ca);
  const setupToken = await waitForSetupToken(() => serviceLogStreams("workerd").stdout, {
    timeoutMs: 15_000,
    intervalMs: 250,
    description: "the first-run setup log line",
  });
  const adminPassword = "smoke-admin-password-123";
  const session = await adminClient.setupWorkspace({
    setupToken,
    workspaceName: "Production Smoke Workspace",
    email: "smoke-admin@example.test",
    handle: "smoke-admin",
    displayName: "Smoke Admin",
    password: adminPassword,
  });
  const generalChannelId = session.generalChannel?.id;
  assert(typeof generalChannelId === "string", `setup response is missing generalChannel.id: ${JSON.stringify(session)}`);
  // Later checks (Attachments, cross-feature chat, Avatars, post-restart persistence) reuse this client.
  smokeAdminClient = adminClient;
  smokeGeneralChannelId = generalChannelId;

  // Open an authenticated WebSocket through Caddy with the session cookie.
  const realtime = await openCaddyWebSocket(ca, adminClient.cookieHeader());
  try {
    const clientMessageId = "smoke-realtime-message-1";
    const body = "Realtime smoke message through Caddy";
    const sentMessage = await adminClient.sendMessage(generalChannelId, {
      body,
      clientMessageId,
      expectedStatus: 201,
    });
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

/**
 * The internal status route is reachable from the private network and from
 * nowhere else: through Caddy, a post with the right token and a valid body
 * gets Caddy's own 404, however the path is spelled. The Worker also answers
 * 404 (it sees X-Confab-Client-Ip), so the check tells the two apart by the Via
 * header, which Caddy puts on every response it proxied and on none of its own.
 */
async function checkInternalRouteThroughCaddy(ca) {
  const at = new Date().toISOString();
  const status = JSON.stringify({
    drill: null,
    status: {
      schemaVersion: 2,
      updatedAt: at,
      run: { problems: [] },
      local: { lastAttemptAt: at, lastOutcome: "ok", failureCode: null, lastSuccessAt: at, snapshotId: "nightly-2026-01-01", bytes: 1, durationMs: 1, mode: "online", outageMs: 0, onlineFallback: null, savedSnapshot: null },
      destinations: {},
    },
  });
  const send = (requestPath, method = "POST") =>
    ops.requestHttp({
      scheme: "https",
      host: "127.0.0.1",
      port: 443,
      servername: LOCAL_HOST,
      ca,
      path: requestPath,
      method,
      headers: { Host: LOCAL_HOST, Authorization: `Bearer ${BACKUP_STATUS_TOKEN}`, "Content-Type": "application/json" },
      body: method === "POST" ? status : undefined,
    });
  const answeredByCaddy = (response) => response.status === 404 && response.headers.via === undefined && response.text === "";
  const unknown = await send("/api/no-such-route");
  assert(
    unknown.status === 404 && /caddy/i.test(unknown.headers.via ?? "") && unknown.text.includes("not_found"),
    `the Worker's own 404 does not carry Caddy's Via header, so this check cannot tell the two apart: ${unknown.status} ${JSON.stringify(unknown.headers)} ${unknown.text}`,
  );
  // Every spelling that a server might resolve to the route, sent as it is written here.
  const resolving = [
    BACKUP_STATUS_PATH,
    `${BACKUP_STATUS_PATH}/`,
    `${BACKUP_STATUS_PATH}?x=1`,
    "//api/internal/backup-status",
    "/api//internal/backup-status",
    "/api/internal//backup-status",
    "/API/Internal/Backup-Status",
    "/api/%69nternal/backup-status",
    "/%61pi/internal/backup-status",
    "/api%2finternal%2fbackup-status",
    "/api/internal%2Fbackup-status",
    "/api/./internal/backup-status",
    "/api/x/../internal/backup-status",
    "/api/x/%2e%2e/internal/backup-status",
    "/api/x/.%2E/internal/backup-status",
    "/.//api/internal/backup-status",
    "//x/../api/internal/backup-status",
    // Caddy decodes %2F before it resolves "..", and the Worker does not.
    "/a%2fb/../api/internal/backup-status",
    "/a%2Fb/%2e%2e/api/internal/backup-status",
    "/a%2fb/.%2E/api/internal/backup-status?x=1",
    "/api/x%2Fy/../internal/backup-status",
    "/a%2fb%2fc/../api/internal/backup-status",
    "/api/internal/x%2fy/../backup-status",
    "/a%5Cb%2fc/../api/internal/backup-status",
    `https://${LOCAL_HOST}${BACKUP_STATUS_PATH}`,
    `https://${LOCAL_HOST}/a%2fb/../api/internal/backup-status`,
    // A target with an opaque part: Caddy sees no path in it and forwards what follows the scheme, an absolute URL.
    `x:http://${LOCAL_HOST}${BACKUP_STATUS_PATH}`,
    `x:http://workerd:8787${BACKUP_STATUS_PATH}`,
    `x:http://workerd:8787${BACKUP_STATUS_PATH}?x=1`,
    `http:http://${LOCAL_HOST}${BACKUP_STATUS_PATH}`,
    `https:https://${LOCAL_HOST}${BACKUP_STATUS_PATH}`,
    `x:${BACKUP_STATUS_PATH}`,
    `x:${BACKUP_STATUS_PATH.slice(1)}`,
    `x://${LOCAL_HOST}${BACKUP_STATUS_PATH}`,
    `//${LOCAL_HOST}${BACKUP_STATUS_PATH}`,
    // A backslash is a separator to a browser's URL parser; Caddy forwards it as %5C.
    "/api\\internal\\backup-status",
    "/api/internal\\backup-status",
    "/api%5Cinternal%5Cbackup-status",
    "/a%2fb\\..\\api/internal/backup-status",
    "/a%2fb/..\\api/internal/backup-status",
    "/a%2fb%5C..%5Capi/internal/backup-status",
  ];
  for (const requestPath of resolving) {
    const response = await send(requestPath);
    assert(answeredByCaddy(response), `POST ${requestPath} through Caddy was not Caddy's own 404: ${response.status} via ${response.headers.via} ${response.text}`);
  }
  assert(answeredByCaddy(await send(BACKUP_STATUS_PATH, "GET")), "GET on the internal route through Caddy reached the Worker");
  const report = await smokeAdminClient.get("/api/admin/backup-status");
  assert(report.status === 200 && report.json().report === null, `a status was stored through Caddy: ${report.text}`);
  // Ordinary targets still reach the Worker: absolute form, single dots inside a segment, other encoded characters, and anything in the query.
  for (const requestPath of [`https://${LOCAL_HOST}/api/health`, `https://${LOCAL_HOST}`, "/api/health?q=/../x", "/api/health?next=%2F..%2Fx", "/a..b/c/", "/.well-known/x", "/reset/a.b", "/x%20y/%F0%9F%91%8D"]) {
    const response = await send(requestPath, "GET");
    assert(response.status === 200 && response.headers.via !== undefined, `GET ${requestPath} through Caddy did not reach the Worker: ${response.status}`);
  }

  // The same token and body from the private network are accepted, so Caddy is what refused them.
  const posted = run("docker", [
    "run", "--rm", "--network", `${projectName}_backend`, "-e", "STATUS_BODY", "-e", "STATUS_TOKEN", NODE_IMAGE,
    "node", "-e",
    `fetch("http://workerd:8787${BACKUP_STATUS_PATH}",{method:"POST",headers:{authorization:"Bearer "+process.env.STATUS_TOKEN},body:process.env.STATUS_BODY}).then(r=>console.log(r.status))`,
  ], { env: { STATUS_BODY: status, STATUS_TOKEN: BACKUP_STATUS_TOKEN } });
  assert(posted.stdout.trim() === "204", `a post from the private network returned ${posted.stdout.trim()}`);
  const stored = await smokeAdminClient.get("/api/admin/backup-status");
  assert(stored.json().report?.status.local.snapshotId === "nightly-2026-01-01", `the private-network post was not stored: ${stored.text}`);
  return `${resolving.length} spellings of ${BACKUP_STATUS_PATH} got Caddy's 404 with a valid token; the same post from the private network was stored`;
}

async function checkAttachmentsThroughCaddy() {
  assert(
    smokeAdminClient !== undefined && typeof smokeGeneralChannelId === "string",
    "Attachment smoke requires the earlier setup session",
  );
  const pngBytes = Buffer.from("smoke-png-attachment-bytes");
  const htmlBytes = Buffer.from(`<!doctype html><p>${CANARIES.attachmentBody}</p>`);
  const filenameCanary = `${CANARIES.attachmentFilename}.html`;

  // Stream two raw files through Caddy: a safe raster image and an HTML download.
  const uploads = [];
  for (const file of [
    { encodedFilename: "smoke%20image.png", expectedFilename: "smoke image.png", bytes: pngBytes, contentType: "image/png" },
    { encodedFilename: encodeURIComponent(filenameCanary), expectedFilename: filenameCanary, bytes: htmlBytes, contentType: "text/html" },
  ]) {
    const body = await smokeAdminClient.uploadAttachment({
      bytes: file.bytes,
      encodedFilename: file.encodedFilename,
      contentType: file.contentType,
    });
    assert(
      typeof body?.attachment?.id === "string" && body.attachment.id.startsWith("att_"),
      `upload response is missing an opaque Attachment ID: ${JSON.stringify(body)}`,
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
  const message = await smokeAdminClient.sendMessage(smokeGeneralChannelId, {
    body: "Attachment smoke message",
    clientMessageId: "smoke-attachment-message-1",
    attachmentIds: uploads.map((upload) => upload.id),
    expectedStatus: 201,
  });
  assert(
    Array.isArray(message?.attachments) && message.attachments.length === 2,
    `Message response is missing Attachment metadata: ${JSON.stringify(message)}`,
  );
  assert(
    message.attachments[0].id === uploads[0].id && message.attachments[1].id === uploads[1].id,
    "Message Attachment order or IDs differ from the claimed uploads",
  );

  // Safe raster images stream inline; HTML downloads with attachment disposition and nosniff.
  const pngDownload = await smokeAdminClient.downloadAttachment(uploads[0].id);
  assert(pngDownload.status === 200, `PNG Attachment download returned ${pngDownload.status}`);
  assert(
    pngDownload.rawBody.equals(pngBytes),
    "PNG Attachment bytes did not round-trip through Caddy and local R2",
  );
  assert(String(pngDownload.headers["content-type"] ?? "") === "image/png", `PNG content-type was ${JSON.stringify(pngDownload.headers["content-type"])}`);
  assert(String(pngDownload.headers["content-disposition"] ?? "").startsWith("inline; "), `PNG disposition was ${JSON.stringify(pngDownload.headers["content-disposition"])}`);
  assertCaddySecurityHeaders(pngDownload, "PNG Attachment download", { expectAttachmentSandboxCsp: true });

  const htmlDownload = await smokeAdminClient.downloadAttachment(uploads[1].id);
  assert(htmlDownload.status === 200, `HTML Attachment download returned ${htmlDownload.status}`);
  assert(
    htmlDownload.rawBody.equals(htmlBytes),
    "HTML Attachment bytes did not round-trip through Caddy and local R2",
  );
  assert(String(htmlDownload.headers["content-type"] ?? "") === "text/html", `HTML content-type was ${JSON.stringify(htmlDownload.headers["content-type"])}`);
  assert(String(htmlDownload.headers["content-disposition"] ?? "").startsWith("attachment; "), `HTML disposition was ${JSON.stringify(htmlDownload.headers["content-disposition"])}`);
  assertCaddySecurityHeaders(htmlDownload, "HTML Attachment download", { expectAttachmentSandboxCsp: true });

  // Unauthenticated downloads are rejected; cross-origin uploads are rejected.
  const anonymousDownload = await smokeAdminClient.fork().downloadAttachment(uploads[0].id);
  assert(anonymousDownload.status === 401, `unauthenticated Attachment download returned ${anonymousDownload.status}`);
  const crossOriginUpload = await smokeAdminClient.post("/api/attachments", {
    headers: {
      "Content-Type": "text/plain",
      "X-Confab-Filename": "cross-origin.txt",
      Origin: "https://evil.example",
    },
    body: Buffer.from("blocked"),
  });
  assert(crossOriginUpload.status === 403, `cross-origin Attachment upload returned ${crossOriginUpload.status}`);
  assert(crossOriginUpload.json().error?.code === "origin_not_allowed", `unexpected cross-origin upload body: ${crossOriginUpload.text}`);

  smokeAttachment = { id: uploads[0].id, filename: uploads[0].filename, bytes: pngBytes };
  return `2 streamed uploads + Attachment Message + inline PNG and attachment HTML downloads through Caddy; bytes round-tripped through local R2; unauthenticated 401 and cross-origin upload 403`;
}

async function checkCrossFeatureChatThroughCaddy(ca) {
  assert(
    smokeAdminClient !== undefined && typeof smokeGeneralChannelId === "string",
    "Cross-feature chat smoke requires the earlier setup session",
  );
  const adminClient = smokeAdminClient;

  // Admin invites a second Member over Caddy; the raw token travels only in
  // the returned link fragment and the acceptance POST body.
  const bobEmail = "smoke-member@example.test";
  const bobHandle = "smoke-member";
  const bobDisplayName = "Smoke Member";
  const bobPassword = "smoke-member-password-123";
  const { client: bobClient, session: bobSession } = await adminClient.inviteAndAccept({
    email: bobEmail,
    handle: bobHandle,
    displayName: bobDisplayName,
    password: bobPassword,
  });
  const bobUserId = bobSession.user?.id;
  assert(typeof bobUserId === "string", "invite acceptance response is missing the new Member id");
  smokeBobClient = bobClient;

  const bobRealtime = await openCaddyWebSocket(ca, bobClient.cookieHeader());
  try {
    const getConversations = async () => {
      const conversations = await bobClient.listConversations();
      const general = conversations.find((conversation) => conversation.id === smokeGeneralChannelId);
      assert(general !== undefined, "Bob's sidebar is missing #general");
      return general;
    };
    const getMentions = () => bobClient.listMentions();

    // An Admin root Message carries Markdown, raw HTML (source preserved), and
    // a direct @handle Mention. The Mention resolves only for the active Member.
    const mentionBody = `Cross-feature **Markdown** check for @${bobHandle} with \`inline code\` and <script>alert(1)</script>`;
    const root = await adminClient.sendMessage(smokeGeneralChannelId, {
      body: mentionBody,
      clientMessageId: "smoke-cross-feature-mention-1",
      expectedStatus: 201,
    });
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
    const reactionAdd = await bobClient.addReaction(root.id, "🚀");
    const addedReaction = reactionAdd.message?.reactions?.[0];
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

    const adminMessages = await adminClient.listMessages(smokeGeneralChannelId);
    const adminRoot = adminMessages.messages?.find((message) => message.id === root.id);
    const adminReaction = adminRoot?.reactions?.[0];
    assert(
      adminReaction?.emoji === "🚀" &&
        adminReaction.count === 1 &&
        adminReaction.reactedByMe === false &&
        adminReaction.reactors?.[0]?.handle === bobHandle,
      `Admin did not see Bob's Reaction as who-reacted: ${JSON.stringify(adminReaction)}`,
    );

    const reactionRemove = await bobClient.removeReaction(root.id, "🚀");
    assert(
      reactionRemove.message?.reactions?.length === 0,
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
    const readResponse = await bobClient.markConversationRead(smokeGeneralChannelId);
    const readState = readResponse.readState;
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
    const reply = await adminClient.sendReply(smokeGeneralChannelId, root.id, {
      body: `Thread reply for @${bobHandle}`,
      clientMessageId: "smoke-cross-feature-reply-1",
      expectedStatus: 201,
    });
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
    const bobMessages = await bobClient.listMessages(smokeGeneralChannelId);
    const bobRoot = bobMessages.messages?.find((message) => message.id === root.id);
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

    const threadReadResponse = await bobClient.markThreadRead(smokeGeneralChannelId, root.id);
    const threadState = threadReadResponse.threadState;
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
    const privateChannel = await adminClient.createChannel({
      slug: "smoke-private",
      visibility: "private",
    });
    await adminClient.sendMessage(privateChannel.id, {
      body: "Private smoke canary for non-members",
      clientMessageId: "smoke-private-message-1",
      expectedStatus: 201,
    });
    const bobDirectory = await bobClient.listChannels();
    assert(
      !bobDirectory.some((channel) => channel.slug === "smoke-private"),
      "private Channel leaked into Bob's directory",
    );
    const bobPrivateRead = await bobClient.get(`/api/conversations/${privateChannel.id}/messages`);
    assert(
      bobPrivateRead.status === 404 && !bobPrivateRead.text.includes("Private smoke canary"),
      `private Channel Messages leaked to a non-member through Caddy: ${bobPrivateRead.status} ${bobPrivateRead.text.slice(0, 200)}`,
    );
  } finally {
    await closeWebSocket(bobRealtime.socket);
  }

  return `invite + second-Member acceptance, Markdown/mention source + structured Mention, live message.created/reaction.updated/read-state.updated (Conversation + Thread), Reaction add/remove counts/who-reacted, Mention unread/read clearing, and private-Channel non-member isolation through Caddy`;
}

async function checkAvatarsThroughCaddy() {
  assert(
    smokeAdminClient !== undefined && smokeBobClient !== undefined,
    "Avatar smoke requires authenticated Admin and Member sessions",
  );
  const avatarBytes = makeAvatarPng(
    { top: [91, 33, 182], bottom: [29, 155, 209], accent: [248, 250, 252] },
    64,
  );
  const uploaded = await smokeAdminClient.uploadAvatar(avatarBytes);
  const imageUrl = uploaded.user?.avatar?.imageUrl;
  assert(
    typeof imageUrl === "string" && imageUrl.startsWith("/api/avatars/avt_"),
    `Avatar upload did not return an opaque /api/avatars/avt_... imageUrl: ${JSON.stringify(uploaded.user?.avatar)}`,
  );

  // Authenticated Member fetches the Avatar through Caddy and verifies exact
  // bytes plus immutable private cache, nosniff, sandbox CSP, and Caddy headers.
  const memberDownload = await smokeBobClient.downloadAvatar(imageUrl);
  assertAvatarDownloadResponse(memberDownload, avatarBytes, {
    label: "Avatar download through Caddy as Member",
  });
  assertCaddySecurityHeaders(memberDownload, "Avatar download through Caddy", {
    expectAttachmentSandboxCsp: true,
  });

  // Unauthenticated Avatar fetches are rejected with 401.
  const anonymousDownload = await smokeAdminClient.fork().downloadAvatar(imageUrl);
  assert(
    anonymousDownload.status === 401 && anonymousDownload.json().error?.code === "unauthenticated",
    `unauthenticated Avatar download through Caddy returned ${anonymousDownload.status}: ${anonymousDownload.text.slice(0, 200)}`,
  );

  smokeAvatar = { imageUrl, bytes: avatarBytes };
  return `uploaded PNG User Avatar (${avatarBytes.length} bytes), authenticated Member fetch 200 through Caddy with exact bytes + Cache-Control "${AVATAR_CACHE_CONTROL}" + nosniff + sandbox CSP, unauthenticated 401`;
}

async function checkV02DailyDriverThroughCaddy(ca) {
  assert(
    smokeAdminClient !== undefined &&
      smokeBobClient !== undefined &&
      typeof smokeGeneralChannelId === "string",
    "v0.2 smoke requires authenticated Admin and Member sessions",
  );

  const bobMe = await smokeBobClient.getMe();
  const bobUserId = bobMe.user?.id;
  assert(typeof bobUserId === "string", "v0.2 smoke could not determine Bob's User ID");

  const topic = "Production smoke v0.2 Channel topic";
  const searchBodyToken = "constellation";
  const searchAttachmentFilename = "smoke-v02-handbook.txt";
  const searchAttachmentToken = "smoke-v02-handbook";
  const tombstonedToken = "ephemeraltombstonecanary";

  const bobRealtime = await openCaddyWebSocket(ca, smokeBobClient.cookieHeader());
  try {
    // Ephemeral online Presence snapshot arrives immediately on /ws connect.
    const presenceSnapshot = await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "presence.snapshot" &&
        Array.isArray(candidate.payload?.onlineUserIds) &&
        candidate.payload.onlineUserIds.includes(bobUserId),
      "an initial presence.snapshot event carrying Bob's User ID through Caddy",
    );
    assert(
      presenceSnapshot.payload.onlineUserIds.includes(bobUserId),
      `presence.snapshot did not include Bob: ${JSON.stringify(presenceSnapshot)}`,
    );

    // Channel topic update on #general by Admin + live conversation.updated event.
    const updatedChannel = await smokeAdminClient.updateChannelTopic(smokeGeneralChannelId, topic);
    assert(
      updatedChannel?.topic === topic,
      `unexpected #general Channel topic response: ${JSON.stringify(updatedChannel)}`,
    );
    await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "conversation.updated" &&
        candidate.payload?.conversationId === smokeGeneralChannelId &&
        candidate.payload?.conversation?.channel?.topic === topic,
      "a live conversation.updated event for the #general Channel topic through Caddy",
    );

    // Full-text Search: Message body, Attachment filename, Tombstone exclusion,
    // and private-Channel isolation (ADR-0003).
    const handbookUpload = await smokeAdminClient.uploadAttachment({
      bytes: Buffer.from("Smoke v0.2 handbook bytes"),
      filename: searchAttachmentFilename,
      contentType: "text/plain",
    });
    const runbookMessage = await smokeAdminClient.sendMessage(smokeGeneralChannelId, {
      body: `Smoke v0.2 ${searchBodyToken} runbook`,
      clientMessageId: "smoke-v02-runbook-1",
      attachmentIds: [handbookUpload.attachment.id],
      expectedStatus: 201,
    });
    const doomedMessage = await smokeAdminClient.sendMessage(smokeGeneralChannelId, {
      body: `Temporary ${tombstonedToken} message to delete`,
      clientMessageId: "smoke-v02-tombstone-1",
      expectedStatus: 201,
    });

    const bodySearch = await smokeBobClient.searchMessages(`${searchBodyToken} in:#general`);
    assert(
      bodySearch.results?.some((item) => item.messageId === runbookMessage.id),
      `Search by Message body missed runbook Message: ${JSON.stringify(bodySearch)}`,
    );
    const attachmentSearch = await smokeBobClient.searchMessages(
      `${searchAttachmentToken} has:attachment`,
    );
    assert(
      attachmentSearch.results?.some((item) => item.messageId === runbookMessage.id),
      `Search by Attachment filename missed runbook Message: ${JSON.stringify(attachmentSearch)}`,
    );
    const preDeleteSearch = await smokeBobClient.searchMessages(tombstonedToken);
    assert(
      preDeleteSearch.results?.some((item) => item.messageId === doomedMessage.id),
      `Search before Tombstone missed doomed Message: ${JSON.stringify(preDeleteSearch)}`,
    );
    await smokeAdminClient.deleteMessage(doomedMessage.id);
    const postDeleteSearch = await smokeBobClient.searchMessages(tombstonedToken);
    assert(
      Array.isArray(postDeleteSearch.results) && postDeleteSearch.results.length === 0,
      `Tombstoned Message was still returned by Search: ${JSON.stringify(postDeleteSearch)}`,
    );
    const privateLeakSearch = await smokeBobClient.searchMessages("Private smoke canary");
    assert(
      Array.isArray(privateLeakSearch.results) && privateLeakSearch.results.length === 0,
      `Search leaked private Channel Message to non-member Bob: ${JSON.stringify(privateLeakSearch)}`,
    );

    // Conversation Pin add + list + live pin.updated event.
    const pinResult = await smokeAdminClient.pinMessage(smokeGeneralChannelId, runbookMessage.id, {
      expectedStatus: 201,
    });
    assert(
      pinResult.pin?.message?.id === runbookMessage.id && pinResult.pinCount === 1,
      `unexpected Pin response: ${JSON.stringify(pinResult)}`,
    );
    await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "pin.updated" &&
        candidate.payload?.conversationId === smokeGeneralChannelId &&
        candidate.payload?.action === "pinned" &&
        candidate.payload?.messageId === runbookMessage.id &&
        candidate.payload?.pinCount === 1,
      "a live pin.updated event through Caddy",
    );
    const pins = await smokeBobClient.listPins(smokeGeneralChannelId);
    assert(
      pins.length === 1 && pins[0].message?.id === runbookMessage.id,
      `unexpected #general Pins list: ${JSON.stringify(pins)}`,
    );

    // Notification preference update + live notification-preference.updated event.
    const notifResult = await smokeBobClient.setNotificationPreference(
      smokeGeneralChannelId,
      "muted",
    );
    assert(
      notifResult.conversationId === smokeGeneralChannelId && notifResult.level === "muted",
      `unexpected Notification preference response: ${JSON.stringify(notifResult)}`,
    );
    await waitForWebSocketEvent(
      bobRealtime,
      (candidate) =>
        candidate !== null &&
        candidate.type === "notification-preference.updated" &&
        candidate.payload?.conversationId === smokeGeneralChannelId &&
        candidate.payload?.level === "muted",
      "a live notification-preference.updated event through Caddy",
    );
    const bobConversations = await smokeBobClient.listConversations();
    const bobGeneral = bobConversations.find((c) => c.id === smokeGeneralChannelId);
    assert(
      bobGeneral?.channel?.topic === topic && bobGeneral?.notificationPreference === "muted",
      `Bob's #general summary did not reflect topic and muted Notification preference: ${JSON.stringify(bobGeneral)}`,
    );

    smokeV02State = {
      topic,
      pinnedMessageId: runbookMessage.id,
      searchBodyToken,
      searchAttachmentToken,
      tombstonedToken,
      notificationPreference: "muted",
    };
  } finally {
    await closeWebSocket(bobRealtime.socket);
  }

  return `presence.snapshot, FTS5 Search (body + Attachment filename + Tombstone exclusion + private-Channel isolation), #general Channel topic, Conversation Pin + pin.updated, and muted Notification preference + notification-preference.updated verified through Caddy`;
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
  assert(
    findAccess("PUT", "/api/auth/me/avatar", 200) !== undefined,
    "Caddy access log has no PUT /api/auth/me/avatar 200 entry",
  );
  assert(
    accessLogs.some(
      (entry) =>
        entry.request?.method === "GET" &&
        String(entry.request?.uri ?? "").startsWith("/api/avatars/avt_") &&
        entry.status === 200,
    ),
    "Caddy access log has no Avatar download 200 entry",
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
  assert(
    appEvents.some(
      (event) => isRequestEvent(event) && event.method === "PUT" && event.path === "/api/auth/me/avatar" && event.status === 200,
    ),
    "no JSON request log for Avatar upload 200",
  );
  assert(
    appEvents.some(
      (event) =>
        isRequestEvent(event) &&
        event.method === "GET" &&
        String(event.path ?? "").startsWith("/api/avatars/avt_") &&
        event.status === 200,
    ),
    "no JSON request log for Avatar download 200",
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
  const beforeSqlite = beforeFiles.filter((file) => file.includes("confab-Workspace/") && file.endsWith(".sqlite"));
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
  const ca = readFileSync(rootCaFile, "utf8");
  const probeClient = createCaddyClient(ca);
  const unavailable = await poll(
    async () => {
      const response = await probeClient.get("/api/health");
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
      const response = await probeClient.get("/api/health");
      return response.status === 200;
    },
    "Caddy health checks and HTTPS /api/health to recover after workerd restart",
    15_000,
    500,
  );

  const afterFiles = await copyDataDir(path.join(tmpDir, "data-after"));
  const afterSqlite = afterFiles.filter((file) => file.includes("confab-Workspace/") && file.endsWith(".sqlite"));
  for (const file of beforeSqlite) {
    assert(afterFiles.includes(file), `Workspace file ${file} did not survive the restart (after: ${JSON.stringify(afterSqlite)})`);
  }
  const afterR2 = afterFiles.filter((file) => file.startsWith("r2/") && !file.endsWith("/"));
  for (const file of beforeR2) {
    assert(afterFiles.includes(file), `local R2 Attachment file ${file} did not survive the restart`);
  }

  // The Attachment and User Avatar uploaded before the restart still stream
  // from local R2 with their SQLite metadata intact after workerd recovers.
  assert(smokeAttachment !== undefined, "Attachment smoke state is missing before the restart check");
  const attachmentAfterRestart = await smokeAdminClient.downloadAttachment(smokeAttachment.id);
  assert(
    attachmentAfterRestart.status === 200,
    `Attachment download after workerd restart returned ${attachmentAfterRestart.status}`,
  );
  assert(
    attachmentAfterRestart.rawBody.equals(smokeAttachment.bytes),
    "Attachment bytes changed or were lost across a workerd restart",
  );

  assert(smokeAvatar !== undefined, "Avatar smoke state is missing before the restart check");
  const adminMeAfterRestart = await smokeAdminClient.getMe();
  assert(
    adminMeAfterRestart.user?.avatar?.imageUrl === smokeAvatar.imageUrl,
    `Admin Avatar metadata changed or was lost across restart: ${JSON.stringify(adminMeAfterRestart.user?.avatar)}`,
  );
  const avatarAfterRestart = await smokeBobClient.downloadAvatar(smokeAvatar.imageUrl);
  assertAvatarDownloadResponse(avatarAfterRestart, smokeAvatar.bytes, {
    label: "Avatar download after workerd restart",
  });
  assertCaddySecurityHeaders(avatarAfterRestart, "Avatar download after workerd restart", {
    expectAttachmentSandboxCsp: true,
  });
  const unauthenticatedAvatarAfterRestart = await smokeAdminClient.fork().downloadAvatar(smokeAvatar.imageUrl);
  assert(
    unauthenticatedAvatarAfterRestart.status === 401,
    `unauthenticated Avatar download after workerd restart returned ${unauthenticatedAvatarAfterRestart.status}`,
  );

  // v0.2 Search (including Attachment filename + Tombstone exclusion), Channel
  // topic, Pin, and Notification preference must also survive the workerd restart.
  assert(smokeV02State !== undefined, "v0.2 smoke state is missing before the restart check");
  const bodySearchAfterRestart = await smokeBobClient.searchMessages(
    `${smokeV02State.searchBodyToken} in:#general`,
  );
  assert(
    bodySearchAfterRestart.results?.some((item) => item.messageId === smokeV02State.pinnedMessageId),
    `Search by Message body lost result after restart: ${JSON.stringify(bodySearchAfterRestart)}`,
  );
  const attachmentSearchAfterRestart = await smokeBobClient.searchMessages(
    `${smokeV02State.searchAttachmentToken} has:attachment`,
  );
  assert(
    attachmentSearchAfterRestart.results?.some(
      (item) => item.messageId === smokeV02State.pinnedMessageId,
    ),
    `Search by Attachment filename lost result after restart: ${JSON.stringify(attachmentSearchAfterRestart)}`,
  );
  const tombstonedSearchAfterRestart = await smokeBobClient.searchMessages(
    smokeV02State.tombstonedToken,
  );
  assert(
    Array.isArray(tombstonedSearchAfterRestart.results) &&
      tombstonedSearchAfterRestart.results.length === 0,
    `Tombstoned Message reappeared in Search after restart: ${JSON.stringify(tombstonedSearchAfterRestart)}`,
  );
  const conversationsAfterRestart = await smokeBobClient.listConversations();
  const generalAfterRestart = conversationsAfterRestart.find((c) => c.id === smokeGeneralChannelId);
  assert(
    generalAfterRestart?.channel?.topic === smokeV02State.topic,
    `#general Channel topic lost across restart: ${JSON.stringify(generalAfterRestart?.channel)}`,
  );
  assert(
    generalAfterRestart?.notificationPreference === smokeV02State.notificationPreference,
    `Bob's #general Notification preference lost across restart: ${JSON.stringify(generalAfterRestart?.notificationPreference)}`,
  );
  const pinsAfterRestart = await smokeBobClient.listPins(smokeGeneralChannelId);
  assert(
    pinsAfterRestart.length === 1 && pinsAfterRestart[0].message?.id === smokeV02State.pinnedMessageId,
    `#general Pins lost across restart: ${JSON.stringify(pinsAfterRestart)}`,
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

  return `graceful SIGTERM exit 0 in ${stopElapsedMs}ms; Caddy returned 503 while down and recovered to 200; ${afterSqlite.length} Workspace SQLite files and ${afterR2.length} local R2 files persisted in /data volume across restart; seeded Attachment, User Avatar, Search, Channel topic, Pin, and Notification preference persisted after restart`;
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
    console.log(
      `  Tear down with: ${ops.composeCommandLine(composeConfig, projectName, ["down", "-v"], composeEnv)}`,
    );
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
      "CONFAB_DOMAIN=localhost",
      "CONFAB_ACME_EMAIL=ops@localhost.test",
      `BACKUP_STATUS_TOKEN_SHA256=${crypto.createHash("sha256").update(BACKUP_STATUS_TOKEN).digest("hex")}`,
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
    // From the checkout: the smoke's project directory holds only compose.yaml and the Caddyfile.
    run("docker", ["build", "-f", "docker/production.Dockerfile", "-t", IMAGE, "."], { timeoutMs: 900_000 });
    console.log("Starting workerd and Caddy on loopback ports 80/443 with Caddy's internal CA...");
    compose("up", "-d", "--no-build", "--remove-orphans");
    console.log("Waiting for HTTPS health through Caddy...");
    const ca = await waitForStackReady();

    checks.push(["production image", () => checkProductionImage()]);
    checks.push(["compose configuration", () => checkComposeConfiguration()]);
    checks.push(["container hardening", () => checkContainerHardening()]);
    checks.push(["TLS and ingress", () => checkTlsAndIngress(ca)]);
    checks.push(["authenticated realtime through Caddy", () => checkRealtimeThroughCaddy(ca)]);
    checks.push(["internal backup status route is not reachable through Caddy", () => checkInternalRouteThroughCaddy(ca)]);
    checks.push(["Attachment upload/download through Caddy", () => checkAttachmentsThroughCaddy()]);
    checks.push(["cross-feature chat through Caddy", () => checkCrossFeatureChatThroughCaddy(ca)]);
    checks.push(["User Avatar upload/download through Caddy", () => checkAvatarsThroughCaddy()]);
    checks.push([
      "v0.2 Search, Channel topic, Pins, and Notification preferences through Caddy",
      () => checkV02DailyDriverThroughCaddy(ca),
    ]);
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
