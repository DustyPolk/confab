// One load-generator process. The orchestrator (run.mjs) forks several of
// these and drives them over IPC. Each owns a slice of simulated Members: one
// WebSocket per Member, an open-loop (Poisson) action schedule, and its own
// latency histograms. Open loop means an action fires at its scheduled time
// whether or not earlier requests have answered, so a slow server shows up as
// latency instead of silently lowering the offered load.
import http from "node:http";
import { readFileSync } from "node:fs";

import WebSocket from "ws";

import { Histogram } from "./histogram.mjs";
import { mulberry32 } from "./seed.mjs";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_IN_FLIGHT = 4_000;
const EMOJIS = ["👍", "🎉", "❤️", "😂", "👀", "🚀"];
const SEARCH_WORDS = ["deploy", "review", "release", "incident", "roadmap", "latency", "migration", "customer"];

const nowMs = () => performance.timeOrigin + performance.now();

let config;
let manifest;
let random;
let agent;
let users = []; // simulated Members owned by this process
let stats;
let running = false;
let scheduleTimer = null;
let inFlight = 0;
let sendCounter = 0;
// Event-loop lag: how late a 50 ms timer fires. A saturated generator shows
// up here before it shows up anywhere else.
const LAG_INTERVAL_MS = 50;
let lag = new Histogram();
function startLagMonitor() {
  let expected = performance.now() + LAG_INTERVAL_MS;
  setInterval(() => {
    const now = performance.now();
    lag.record(Math.max(0.001, now - expected));
    expected = now + LAG_INTERVAL_MS;
  }, LAG_INTERVAL_MS);
}

function freshStats() {
  return {
    routes: {}, // name -> { hist, status: { code: count } }
    delivery: {}, // kind -> Histogram (send start -> frame received)
    frames: {}, // type -> count
    frameBytes: 0,
    // [marker, conversationIndex, kind]: sends that started in this window. A
    // send's frames usually arrive before its HTTP response, so it is filed
    // under the window it started in, not the one its response lands in.
    sent: [],
    received: {}, // marker -> count, stable Members only
    closes: {},
    wsErrors: 0,
    backlogSkips: 0,
    errorSamples: {},
    startedAt: nowMs(),
    cpuStart: process.cpuUsage(),
  };
}

function routeStats(name) {
  stats.routes[name] ??= { hist: new Histogram(), status: {} };
  return stats.routes[name];
}

function countStatus(name, status) {
  const route = routeStats(name);
  route.status[status] = (route.status[status] ?? 0) + 1;
}

/** One HTTP request; resolves its status (0 on failure) and records latency under `name`. */
function request(name, user, method, path, body) {
  if (inFlight >= MAX_IN_FLIGHT) {
    stats.backlogSkips += 1;
    countStatus(name, "skipped");
    return Promise.resolve(0);
  }
  inFlight += 1;
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const settle = (status, label) => {
      if (settled) {
        return;
      }
      settled = true;
      inFlight -= 1;
      countStatus(name, label);
      resolve(status);
    };
    const req = http.request(
      `${config.baseUrl}${path}`,
      {
        method,
        agent,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          cookie: `__Host-confab_session=${user.token}`,
          origin: config.baseUrl,
          "x-confab-client-ip": user.ip,
          ...(payload === null ? {} : { "content-type": "application/json", "content-length": payload.length }),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          routeStats(name).hist.record(performance.now() - started);
          if (res.statusCode >= 300) {
            const samples = (stats.errorSamples[`${name} ${res.statusCode}`] ??= []);
            if (samples.length < 3) {
              samples.push(Buffer.concat(chunks).toString("utf8").slice(0, 300));
            }
          }
          settle(res.statusCode, res.statusCode);
        });
        res.on("error", () => settle(0, "error"));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => settle(0, error.message === "timeout" ? "timeout" : "error"));
    req.end(payload);
  });
}

// ---------------------------------------------------------------------------
// Realtime frames
// ---------------------------------------------------------------------------

/** What this Member's Presence dots would show, folded the way the web client does. */
function foldPresence(user, { type, payload }) {
  if (type === "presence.snapshot") {
    user.online = new Set(payload.onlineUserIds);
    return;
  }
  const changes = type === "presence.changed" ? payload : { online: [], offline: [], [payload.status]: [payload.userId] };
  for (const userId of changes.online) {
    user.online.add(userId);
  }
  for (const userId of changes.offline) {
    user.online.delete(userId);
  }
}

const MARKER_PREFIX = '"clientMessageId":"lt.';

function onFrame(user, text) {
  const received = nowMs();
  stats.frameBytes += text.length;
  const typeEnd = text.indexOf('"', 9);
  const type = text.slice(9, typeEnd);
  stats.frames[type] = (stats.frames[type] ?? 0) + 1;
  if (config.trackPresence && type.startsWith("presence.")) {
    foldPresence(user, JSON.parse(text));
    return;
  }
  if (type !== "message.created") {
    return;
  }
  // {"type":"message.created","payload":{"conversationId":"…","sequence":N,"clientMessageId":"…",…,"message":{"id":"…"
  const conversationAt = text.indexOf('"conversationId":"') + 18;
  const conversationId = text.slice(conversationAt, text.indexOf('"', conversationAt));
  const sequenceAt = text.indexOf('"sequence":') + 11;
  const sequence = Number(text.slice(sequenceAt, text.indexOf(",", sequenceAt)));
  const messageIdAt = text.indexOf('"message":{"id":"') + 17;
  const messageId = text.slice(messageIdAt, text.indexOf('"', messageIdAt));
  const isReply = !text.startsWith("null", text.indexOf('"rootMessageId":') + 16);
  const conversation = manifest.conversationsById.get(conversationId);
  if (conversation !== undefined) {
    if (sequence > conversation.lastSequence) {
      conversation.lastSequence = sequence;
    }
    conversation.recentMessages.push(messageId);
    if (conversation.recentMessages.length > 50) {
      conversation.recentMessages.shift();
    }
    if (!isReply) {
      conversation.recentRoots.push(messageId);
      if (conversation.recentRoots.length > 40) {
        conversation.recentRoots.shift();
      }
    }
  }
  const markerAt = text.indexOf(MARKER_PREFIX);
  if (markerAt < 0) {
    return; // not sent by this load test
  }
  const markerEnd = text.indexOf('"', markerAt + MARKER_PREFIX.length);
  const marker = text.slice(markerAt + MARKER_PREFIX.length - 3, markerEnd);
  const sentAt = Number(marker.slice(marker.lastIndexOf(".") + 1)) / 1000;
  const kind = isReply ? "reply" : conversation?.kind === "dm" ? "dm" : conversation?.isGeneral ? "general" : "channel";
  stats.delivery[kind] ??= new Histogram();
  stats.delivery[kind].record(received - sentAt);
  stats.delivery.all ??= new Histogram();
  stats.delivery.all.record(received - sentAt);
  if (user.stable) {
    stats.received[marker] = (stats.received[marker] ?? 0) + 1;
  }
}

function connect(user) {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = new WebSocket(`${config.baseUrl.replace("http", "ws")}/ws?presence=changes`, {
      headers: {
        cookie: `__Host-confab_session=${user.token}`,
        origin: config.baseUrl,
        "x-confab-client-ip": user.ip,
      },
      handshakeTimeout: REQUEST_TIMEOUT_MS,
      // Browsers always offer permessage-deflate and workerd accepts it.
      perMessageDeflate: config.deflate,
    });
    user.socket = socket;
    let opened = false;
    let rejected = false;
    socket.on("open", () => {
      opened = true;
      routeStats("ws_connect").hist.record(performance.now() - started);
      countStatus("ws_connect", 101);
      resolve(true);
    });
    socket.on("unexpected-response", (_req, res) => {
      rejected = true;
      countStatus("ws_connect", res.statusCode);
      res.resume();
      socket.terminate();
    });
    socket.on("message", (data) => onFrame(user, data.toString()));
    socket.on("error", () => {
      stats.wsErrors += 1;
    });
    socket.on("close", (code) => {
      if (user.socket === socket) {
        user.socket = null;
      }
      if (!opened) {
        if (!rejected) {
          countStatus("ws_connect", "failed");
        }
        resolve(false);
        return;
      }
      if (user.closing) {
        user.closing = false;
        return;
      }
      // The server closed a socket this simulation did not close: count it and
      // reconnect after 1 s like the SPA does.
      stats.closes[code] = (stats.closes[code] ?? 0) + 1;
      if (running) {
        setTimeout(() => connect(user), 1_000);
      }
    });
  });
}

async function connectAll(indexes, concurrency) {
  const queue = [...indexes];
  let failures = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      const user = users[queue.shift()];
      if (!(await connect(user))) {
        failures += 1;
      }
    }
  });
  await Promise.all(workers);
  return failures;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const pickFrom = (values) => values[Math.floor(random() * values.length)];

function connectedUser() {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const user = pickFrom(users);
    if (user.socket?.readyState === WebSocket.OPEN && !user.churning) {
      return user;
    }
  }
  return null;
}

function marker() {
  sendCounter += 1;
  return `lt.${config.genId}.${sendCounter}.${Math.round(nowMs() * 1000)}`;
}

async function sendMessage(user) {
  const roll = random();
  let conversation;
  let kind;
  if (roll < config.workload.dmShare && user.dms.length > 0) {
    conversation = pickFrom(user.dms);
    kind = "send_dm";
  } else if (roll < config.workload.dmShare + config.workload.replyShare) {
    conversation = pickFrom(user.channels);
    const root = pickFrom(conversation.recentRoots);
    if (root !== undefined) {
      const clientMessageId = marker();
      const window = stats;
      const status = await request(
        "reply",
        user,
        "POST",
        `/api/conversations/${conversation.id}/threads/${root}/replies`,
        { body: `reply ${pickFrom(SEARCH_WORDS)} ${clientMessageId.slice(3, 12)}`, clientMessageId },
      );
      if (status === 201) {
        window.sent.push([clientMessageId, conversation.index, "reply"]);
      }
      return;
    }
    kind = "send_channel";
  } else {
    kind = "send_channel";
  }
  if (kind === "send_channel") {
    const others = user.channels.filter((channel) => !channel.isGeneral);
    conversation = random() < config.workload.generalShare || others.length === 0 ? manifest.general : pickFrom(others);
    kind = conversation.isGeneral ? "send_general" : "send_channel";
  }
  const clientMessageId = marker();
  const window = stats;
  const status = await request(kind, user, "POST", `/api/conversations/${conversation.id}/messages`, {
    body: `${pickFrom(SEARCH_WORDS)} update from load test ${clientMessageId.slice(3, 14)}`,
    clientMessageId,
  });
  if (status === 201) {
    window.sent.push([clientMessageId, conversation.index, kind]);
  }
}

function react(user) {
  const conversation = pickFrom(user.conversations);
  const messageId = pickFrom(conversation.recentMessages) ?? pickFrom(conversation.recentRoots);
  if (messageId === undefined) {
    return;
  }
  return request("reaction", user, "POST", `/api/messages/${messageId}/reactions`, { emoji: pickFrom(EMOJIS) });
}

function markRead(user) {
  const conversation = pickFrom(user.conversations);
  return request("read", user, "POST", `/api/conversations/${conversation.id}/read`, {
    sequence: conversation.lastSequence,
  });
}

function loadHistory(user) {
  const conversation = pickFrom(user.conversations);
  const older = random() < 0.3 && conversation.lastSequence > 100;
  const query = older ? `?limit=50&before=${Math.floor(random() * (conversation.lastSequence - 50)) + 50}` : "?limit=50";
  return request("history", user, "GET", `/api/conversations/${conversation.id}/messages${query}`);
}

function openThread(user) {
  const conversation = pickFrom(user.channels);
  const root = pickFrom(conversation.recentRoots);
  if (root === undefined) {
    return;
  }
  return request("thread", user, "GET", `/api/conversations/${conversation.id}/threads/${root}`);
}

function loadSidebar(user) {
  return request("sidebar", user, "GET", "/api/conversations");
}

function search(user) {
  const q = encodeURIComponent(`${pickFrom(SEARCH_WORDS)}${random() < 0.5 ? ` ${pickFrom(SEARCH_WORDS)}` : ""}`);
  return request("search", user, "GET", `/api/search?q=${q}`);
}

/** A churning Member closes the tab, stays away 1-5 s, then reopens the app. */
async function churn() {
  const candidates = users.filter((user) => !user.stable && !user.churning && user.socket?.readyState === WebSocket.OPEN);
  if (candidates.length === 0) {
    return;
  }
  const user = pickFrom(candidates);
  user.churning = true;
  user.closing = true;
  user.socket.close(1000, "tab closed");
  await new Promise((resolve) => setTimeout(resolve, 1_000 + random() * 4_000));
  if (!running) {
    user.churning = false;
    return;
  }
  await Promise.all([
    request("me", user, "GET", "/api/auth/me"),
    request("members", user, "GET", "/api/members"),
    request("sidebar", user, "GET", "/api/conversations"),
  ]);
  await connect(user);
  await loadHistory(user);
  user.churning = false;
}

const ACTIONS = {
  send: sendMessage,
  react,
  read: markRead,
  history: loadHistory,
  thread: openThread,
  sidebar: loadSidebar,
  search,
};

/** Poisson schedule over every action at its aggregate rate for this process. */
function startSchedule() {
  const perSecond = {};
  for (const [name, perUserPerMinute] of Object.entries(config.workload.rates)) {
    perSecond[name] = (perUserPerMinute * users.length) / 60;
  }
  const next = {};
  const start = performance.now();
  for (const name of Object.keys(perSecond)) {
    if (perSecond[name] > 0) {
      next[name] = start + (-Math.log(1 - random()) / perSecond[name]) * 1000;
    }
  }
  const tick = () => {
    const now = performance.now();
    for (const name of Object.keys(next)) {
      while (next[name] <= now) {
        next[name] += (-Math.log(1 - random()) / perSecond[name]) * 1000;
        if (name === "churn") {
          void churn();
          continue;
        }
        const user = connectedUser();
        if (user !== null) {
          void ACTIONS[name](user);
        }
      }
    }
    scheduleTimer = setTimeout(tick, 2);
  };
  tick();
}

/** Burst: one Member posts to #general at `rate` messages per second. */
function startBurst(rate, userIndex) {
  const user = users[userIndex];
  const start = performance.now();
  let sent = 0;
  const tick = () => {
    const due = Math.floor(((performance.now() - start) / 1000) * rate);
    while (sent < due) {
      sent += 1;
      const clientMessageId = marker();
      const window = stats;
      void request("send_general", user, "POST", `/api/conversations/${manifest.general.id}/messages`, {
        body: `burst ${clientMessageId.slice(3, 14)}`,
        clientMessageId,
      }).then((status) => {
        if (status === 201) {
          window.sent.push([clientMessageId, manifest.general.index, "send_general"]);
        }
      });
    }
    scheduleTimer = setTimeout(tick, 1);
  };
  tick();
}

function stopSchedule() {
  if (scheduleTimer !== null) {
    clearTimeout(scheduleTimer);
    scheduleTimer = null;
  }
}

function report() {
  const cpu = process.cpuUsage(stats.cpuStart);
  const out = {
    routes: Object.fromEntries(
      Object.entries(stats.routes).map(([name, route]) => [name, { hist: route.hist.toJSON(), status: route.status }]),
    ),
    delivery: Object.fromEntries(Object.entries(stats.delivery).map(([kind, hist]) => [kind, hist.toJSON()])),
    frames: stats.frames,
    frameBytes: stats.frameBytes,
    sent: stats.sent,
    received: stats.received,
    closes: stats.closes,
    wsErrors: stats.wsErrors,
    backlogSkips: stats.backlogSkips,
    wallMs: nowMs() - stats.startedAt,
    cpuMs: (cpu.user + cpu.system) / 1000,
    errorSamples: stats.errorSamples,
    eventLoopP99Ms: lag.quantile(0.99) ?? 0,
    eventLoopMaxMs: lag.quantile(1) ?? 0,
    openSockets: users.filter((user) => user.socket?.readyState === WebSocket.OPEN).length,
    inFlight,
  };
  lag = new Histogram();
  stats = freshStats();
  return out;
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

// Exit with the orchestrator, however it ends.
process.on("disconnect", () => process.exit(0));

process.on("message", async (message) => {
  switch (message.cmd) {
    case "init": {
      config = message;
      random = mulberry32(config.seed * 1000 + config.genId);
      agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
      const raw = JSON.parse(readFileSync(config.manifestPath, "utf8"));
      manifest = { conversationsById: new Map() };
      const conversations = raw.conversations.map((conversation, index) => ({
        ...conversation,
        index,
        isGeneral: index === 0,
        recentMessages: [...conversation.recentRoots],
      }));
      for (const conversation of conversations) {
        manifest.conversationsById.set(conversation.id, conversation);
      }
      manifest.general = conversations[0];
      const byUser = new Map(config.userIndexes.map((index) => [index, { channels: [], dms: [] }]));
      for (const conversation of conversations) {
        for (const member of conversation.members) {
          const entry = byUser.get(member);
          if (entry !== undefined) {
            (conversation.kind === "dm" ? entry.dms : entry.channels).push(conversation);
          }
        }
      }
      const stableSet = new Set(config.stableIndexes);
      users = config.userIndexes.map((index) => {
        const { channels, dms } = byUser.get(index);
        return {
          index,
          token: raw.users[index].token,
          ip: `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`,
          stable: stableSet.has(index),
          channels,
          dms,
          conversations: [...channels, ...dms],
          socket: null,
          online: new Set(),
          churning: false,
          closing: false,
        };
      });
      stats = freshStats();
      startLagMonitor();
      process.send({ cmd: "ready" });
      break;
    }
    case "connect": {
      const started = performance.now();
      const indexes = users.map((_, index) => index).filter((index) => users[index].socket === null);
      const failures = await connectAll(indexes, message.concurrency ?? 50);
      process.send({ cmd: "connected", failures, ms: performance.now() - started });
      break;
    }
    case "presence-check": {
      // Everyone is connected, so every Member must see exactly everyone online.
      const wrong = users.filter((user) => user.online.size !== message.expected).length;
      process.send({ cmd: "presence-checked", wrong });
      break;
    }
    case "connect-prefix": {
      const started = performance.now();
      const indexes = users.map((_, index) => index).filter((index) => index < message.count && users[index].socket === null);
      const failures = await connectAll(indexes, 25);
      process.send({ cmd: "connected", failures, ms: performance.now() - started });
      break;
    }
    case "disconnect": {
      running = false;
      for (const user of users) {
        if (user.socket !== null) {
          user.closing = true;
          user.socket.close(1000, "done");
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      process.send({ cmd: "disconnected" });
      break;
    }
    case "reset": {
      report();
      process.send({ cmd: "reset-done" });
      break;
    }
    case "run": {
      running = true;
      config.workload = message.workload;
      startSchedule();
      process.send({ cmd: "running" });
      break;
    }
    case "burst": {
      running = true;
      startBurst(message.rate, message.localUserIndex);
      process.send({ cmd: "running" });
      break;
    }
    case "stop": {
      stopSchedule();
      process.send({ cmd: "stopped" });
      break;
    }
    case "report": {
      process.send({ cmd: "report", report: report() });
      break;
    }
    case "exit": {
      process.exit(0);
    }
  }
});
