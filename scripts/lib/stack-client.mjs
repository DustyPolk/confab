// Shared operational Workspace HTTP client for scripts/smoke-production.mjs,
// scripts/test-backup-restore.mjs, and scripts/seed-dev.mjs.
//
// Plain ESM using only Node.js built-ins + scripts/lib/ops.mjs so host-side
// operational scripts run directly with Node without a build step.
import crypto from "node:crypto";
import zlib from "node:zlib";

import { poll, requestHttp } from "./ops.mjs";

// A Secure (https) stack names the session cookie with the `__Host-` prefix.
const SESSION_COOKIE_NAMES = Object.freeze(["confab_session", "__Host-confab_session"]);
export const AVATAR_CACHE_CONTROL = "private, max-age=31536000, immutable";
export const SANDBOX_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";
export const DEFAULT_AVATAR_PALETTE = Object.freeze({
  top: [91, 33, 182],
  bottom: [29, 155, 209],
  accent: [248, 250, 252],
});

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SETUP_TOKEN_JSON_REGEX = /"setupToken"\s*:\s*"(setup_[A-Za-z0-9_-]{20,})"/;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/**
 * Generates a deterministic RGBA PNG Avatar image (gradient background +
 * geometric portrait) using only Node's built-in zlib.
 */
export function makeAvatarPng(palette = DEFAULT_AVATAR_PALETTE, size = 128) {
  const { top, bottom, accent } = palette ?? DEFAULT_AVATAR_PALETTE;
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);
  const cx = size / 2;
  const headCy = size * 0.39;
  const headR = size * 0.19;
  const bodyCy = size * 0.94;
  const bodyRx = size * 0.36;
  const bodyRy = size * 0.34;

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // filter: None
    for (let x = 0; x < size; x += 1) {
      const t = (x * 0.35 + y * 0.65) / size;
      let r = Math.round(top[0] + (bottom[0] - top[0]) * t);
      let g = Math.round(top[1] + (bottom[1] - top[1]) * t);
      let b = Math.round(top[2] + (bottom[2] - top[2]) * t);

      const dxHead = x - cx;
      const dyHead = y - headCy;
      const inHead = dxHead * dxHead + dyHead * dyHead <= headR * headR;

      const dxBody = (x - cx) / bodyRx;
      const dyBody = (y - bodyCy) / bodyRy;
      const inBody = dxBody * dxBody + dyBody * dyBody <= 1;

      if (inHead || inBody) {
        r = accent[0];
        g = accent[1];
        b = accent[2];
      }

      const px = rowOffset + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function logStreamsToText(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    if (typeof value.combined === "string") {
      return value.combined;
    }
    return `${typeof value.stdout === "string" ? value.stdout : ""}\n${typeof value.stderr === "string" ? value.stderr : ""}`;
  }
  return "";
}

/**
 * Extracts a first-run setup token (`setup_…`) from workerd logs, preferring
 * structured JSON setup events and falling back to pattern matching.
 */
export function extractSetupTokenFromLogs(logInput) {
  const text = logStreamsToText(logInput);
  if (text.length === 0) {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        parsed.event === "setup" &&
        typeof parsed.setupToken === "string" &&
        parsed.setupToken.startsWith("setup_")
      ) {
        return parsed.setupToken;
      }
    } catch {
      // Ignore non-JSON lines and continue.
    }
  }
  const match = SETUP_TOKEN_JSON_REGEX.exec(text);
  return match ? match[1] : null;
}

/** Polls a log reader until a first-run setup token appears in workerd logs. */
export async function waitForSetupToken(
  readLogs,
  {
    timeoutMs = 20_000,
    intervalMs = 200,
    description = "first-run setup token in workerd logs",
  } = {},
) {
  return poll(
    async () => {
      const logs = await readLogs();
      return extractSetupTokenFromLogs(logs) ?? undefined;
    },
    description,
    timeoutMs,
    intervalMs,
  );
}

/**
 * Extracts the raw invite token from an Invite link fragment (`#inv_…`) and
 * rejects links that leak tokens in query strings or lack a valid fragment.
 */
export function extractInviteToken(inviteUrl) {
  if (typeof inviteUrl !== "string" || inviteUrl.trim() === "") {
    throw new Error(`Invite response is missing inviteUrl: ${JSON.stringify(inviteUrl)}`);
  }
  const parsed = new URL(inviteUrl);
  if (parsed.search !== "") {
    throw new Error(`Invite link carried a query string: ${inviteUrl}`);
  }
  const token = parsed.hash.replace(/^#/, "");
  if (!token.startsWith("inv_")) {
    throw new Error(`Invite link did not carry a raw token in the fragment: ${inviteUrl}`);
  }
  return token;
}

/**
 * Verifies an authenticated Avatar download response: HTTP 200, exact bytes,
 * expected Content-Type, immutable private Cache-Control, nosniff, sandbox CSP,
 * and inline Content-Disposition.
 */
export function assertAvatarDownloadResponse(
  response,
  expectedBytes,
  { label = "Avatar download", contentType = "image/png" } = {},
) {
  response.assertStatus(200, label);
  const expected = Buffer.from(expectedBytes);
  if (!response.rawBody.equals(expected)) {
    throw new Error(
      `${label}: Avatar bytes did not match expected upload (got ${response.rawBody.length} bytes, expected ${expected.length} bytes)`,
    );
  }
  const actualType = response.header("content-type");
  if (actualType !== contentType) {
    throw new Error(`${label}: Content-Type was ${JSON.stringify(actualType)} (expected ${JSON.stringify(contentType)})`);
  }
  const cacheControl = response.header("cache-control");
  if (cacheControl !== AVATAR_CACHE_CONTROL) {
    throw new Error(
      `${label}: Cache-Control was ${JSON.stringify(cacheControl)} (expected ${JSON.stringify(AVATAR_CACHE_CONTROL)})`,
    );
  }
  const nosniff = response.header("x-content-type-options");
  if (nosniff !== "nosniff") {
    throw new Error(`${label}: X-Content-Type-Options was ${JSON.stringify(nosniff)} (expected "nosniff")`);
  }
  const csp = response.header("content-security-policy");
  if (csp !== SANDBOX_CONTENT_SECURITY_POLICY) {
    throw new Error(
      `${label}: Content-Security-Policy was ${JSON.stringify(csp)} (expected ${JSON.stringify(SANDBOX_CONTENT_SECURITY_POLICY)})`,
    );
  }
  const disposition = response.header("content-disposition");
  if (disposition !== "inline") {
    throw new Error(`${label}: Content-Disposition was ${JSON.stringify(disposition)} (expected "inline")`);
  }
  return response;
}

function hasHeader(headers, targetLower) {
  return Object.keys(headers).some((name) => name.toLowerCase() === targetLower);
}

function stripIpv6Brackets(hostname) {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function defaultPortForScheme(scheme) {
  return scheme === "https" ? 443 : 80;
}

export class StackResponse {
  constructor({ status, headers, rawBody, text, tls = null }) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.headers = headers;
    this.rawBody = rawBody;
    this.text = text;
    this.tls = tls;
  }

  header(name) {
    const raw = this.headers[name.toLowerCase()];
    if (raw === undefined) {
      return undefined;
    }
    return Array.isArray(raw) ? raw[0] : raw;
  }

  setCookies() {
    const raw = this.headers["set-cookie"];
    if (raw === undefined) {
      return [];
    }
    return Array.isArray(raw) ? raw : [raw];
  }

  json() {
    try {
      return JSON.parse(this.text);
    } catch (error) {
      throw new Error(
        `Response (status ${this.status}) is not valid JSON: ${this.text.slice(0, 500)}`,
        { cause: error },
      );
    }
  }

  assertStatus(expected, label = "HTTP request") {
    const allowed = Array.isArray(expected) ? expected : [expected];
    if (!allowed.includes(this.status)) {
      const expectedText = allowed.join(" or ");
      throw new Error(
        `${label}: expected HTTP ${expectedText}, got ${this.status}: ${this.text.slice(0, 600)}`,
      );
    }
    return this;
  }

  assertOk(label = "HTTP request") {
    if (!this.ok) {
      let detail = this.text.slice(0, 600);
      try {
        const parsed = JSON.parse(this.text);
        if (parsed && typeof parsed === "object" && parsed.error?.message) {
          detail = `${parsed.error.code ?? "error"}: ${parsed.error.message}`;
        }
      } catch {
        // Keep raw snippet when response is not JSON.
      }
      throw new Error(`${label} failed (${this.status}): ${detail}`);
    }
    return this;
  }
}

export class StackClient {
  constructor(input) {
    const options = typeof input === "string" ? { baseUrl: input } : (input ?? {});
    if (typeof options.baseUrl !== "string" || options.baseUrl.trim() === "") {
      throw new Error("StackClient requires a non-empty baseUrl.");
    }
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported baseUrl protocol ${JSON.stringify(parsed.protocol)}.`);
    }
    this.scheme = parsed.protocol === "https:" ? "https" : "http";
    this.baseUrl = `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")}`;
    this.origin = parsed.origin;
    this.hostHeader = parsed.host;
    this.hostname = stripIpv6Brackets(parsed.hostname);
    this.connectHost = options.connectHost ?? this.hostname;
    this.connectPort =
      options.connectPort !== undefined
        ? options.connectPort
        : parsed.port !== ""
          ? Number(parsed.port)
          : defaultPortForScheme(this.scheme);
    this.ca = options.ca;
    this.caPath = options.caPath ?? null;
    this.servername = options.servername ?? (this.scheme === "https" ? this.hostname : undefined);
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.cookies = new Map();
    if (options.cookies instanceof Map) {
      for (const [k, v] of options.cookies.entries()) {
        this.cookies.set(k, v);
      }
    } else if (options.cookies && typeof options.cookies === "object") {
      for (const [k, v] of Object.entries(options.cookies)) {
        this.cookies.set(k, String(v));
      }
    }
  }

  fork(overrides = {}) {
    return new StackClient({
      baseUrl: this.baseUrl,
      connectHost: this.connectHost,
      connectPort: this.connectPort,
      ca: this.ca,
      caPath: this.caPath,
      servername: this.servername,
      rejectUnauthorized: this.rejectUnauthorized,
      timeoutMs: this.timeoutMs,
      ...overrides,
    });
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  hasCookie(name) {
    return this.cookies.has(name);
  }

  hasSessionCookie() {
    return SESSION_COOKIE_NAMES.some((name) => this.cookies.has(name));
  }

  getCookie(name) {
    return this.cookies.get(name);
  }

  setCookie(name, value) {
    this.cookies.set(name, value);
  }

  clearCookies() {
    this.cookies.clear();
  }

  storeSetCookies(setCookieHeaders) {
    for (const header of setCookieHeaders) {
      const pair = header.split(";")[0]?.trim() ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        continue;
      }
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (/(?:^|;\s*)max-age=(?:0|-\d+)/i.test(header) || value.length === 0) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  async request(
    method,
    requestPath,
    {
      json,
      body,
      headers = {},
      timeoutMs = this.timeoutMs,
      scheme = this.scheme,
      host = this.connectHost,
      port = this.connectPort,
      ca = this.ca,
      caPath = this.caPath,
      servername = this.servername,
      rejectUnauthorized = this.rejectUnauthorized,
      sendCookies = true,
      updateCookies,
      sendOrigin,
    } = {},
  ) {
    const upperMethod = String(method).toUpperCase();
    const requestHeaders = { ...headers };
    if (!hasHeader(requestHeaders, "host")) {
      requestHeaders.Host = this.hostHeader;
    }

    let payload;
    if (json !== undefined) {
      payload = Buffer.from(JSON.stringify(json), "utf8");
      if (!hasHeader(requestHeaders, "content-type")) {
        requestHeaders["Content-Type"] = "application/json";
      }
    } else if (body !== undefined && body !== null) {
      payload = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
    }

    const explicitCookie = hasHeader(requestHeaders, "cookie");
    if (sendCookies && !explicitCookie && this.cookies.size > 0) {
      requestHeaders.Cookie = this.cookieHeader();
    }

    const shouldSendOrigin = sendOrigin ?? !SAFE_METHODS.has(upperMethod);
    if (shouldSendOrigin && !hasHeader(requestHeaders, "origin")) {
      requestHeaders.Origin = this.origin;
    }

    const raw = await requestHttp({
      scheme,
      host,
      port,
      path: requestPath,
      method: upperMethod,
      headers: requestHeaders,
      body: payload,
      ca,
      caPath,
      servername: scheme === "https" ? servername : undefined,
      rejectUnauthorized,
      timeoutMs,
    });

    const response = new StackResponse({
      status: raw.status,
      headers: raw.headers,
      rawBody: raw.rawBody,
      text: raw.text,
      tls: raw.tls,
    });

    const shouldUpdateCookies = updateCookies ?? (sendCookies && !explicitCookie);
    if (shouldUpdateCookies) {
      this.storeSetCookies(response.setCookies());
    }

    return response;
  }

  get(requestPath, options) {
    return this.request("GET", requestPath, options);
  }

  post(requestPath, options) {
    return this.request("POST", requestPath, options);
  }

  put(requestPath, options) {
    return this.request("PUT", requestPath, options);
  }

  patch(requestPath, options) {
    return this.request("PATCH", requestPath, options);
  }

  delete(requestPath, options) {
    return this.request("DELETE", requestPath, options);
  }

  // -------------------------------------------------------------------------
  // High-level Workspace flows
  // -------------------------------------------------------------------------

  async getHealth(options) {
    const response = await this.get("/api/health", options);
    response.assertStatus(200, "GET /api/health");
    return response.json();
  }

  async getSetupStatus(options) {
    const response = await this.get("/api/setup", options);
    response.assertStatus(200, "GET /api/setup");
    return response.json();
  }

  async setupWorkspace({ setupToken, workspaceName, email, handle, displayName, password }) {
    const response = await this.post("/api/setup", {
      json: { setupToken, workspaceName, email, handle, displayName, password },
    });
    response.assertStatus(201, "first-run setup");
    if (!this.hasSessionCookie()) {
      throw new Error("first-run setup did not set a session cookie");
    }
    return response.json();
  }

  async signIn({ email, password }) {
    const response = await this.post("/api/auth/login", {
      json: { email, password },
    });
    response.assertStatus(200, "User sign-in");
    if (!this.hasSessionCookie()) {
      throw new Error("User sign-in did not set a session cookie");
    }
    return response.json();
  }

  async getMe() {
    const response = await this.get("/api/auth/me");
    response.assertStatus(200, "GET /api/auth/me");
    return response.json();
  }

  async createInvite({ email }) {
    const response = await this.post("/api/admin/invites", {
      json: { email },
    });
    response.assertStatus(201, `create Invite for ${email}`);
    const data = response.json();
    const token = extractInviteToken(data.inviteUrl);
    return { ...data, token };
  }

  async acceptInvite({ token, handle, displayName, password }) {
    const response = await this.post("/api/invites/accept", {
      json: { token, handle, displayName, password },
    });
    response.assertStatus(201, `accept Invite for @${handle}`);
    if (!this.hasSessionCookie()) {
      throw new Error("Invite acceptance did not set a session cookie");
    }
    return response.json();
  }

  async inviteAndAccept({ email, handle, displayName, password }) {
    const invite = await this.createInvite({ email });
    const client = this.fork();
    const session = await client.acceptInvite({
      token: invite.token,
      handle,
      displayName,
      password,
    });
    return { client, session, invite };
  }

  async listAdminMembers() {
    const response = await this.get("/api/admin/members");
    response.assertStatus(200, "GET /api/admin/members");
    return response.json().members ?? [];
  }

  async listChannels() {
    const response = await this.get("/api/channels");
    response.assertStatus(200, "GET /api/channels");
    return response.json().channels ?? [];
  }

  async getGeneralChannel() {
    const channels = await this.listChannels();
    const general = channels.find((channel) => channel.isGeneral === true);
    if (general === undefined || typeof general.id !== "string") {
      throw new Error("No #general Channel found in directory");
    }
    return general;
  }

  async listConversations() {
    const response = await this.get("/api/conversations");
    response.assertStatus(200, "GET /api/conversations");
    return response.json().conversations ?? [];
  }

  async createChannel({ slug, visibility = "public" }) {
    const response = await this.post("/api/channels", {
      json: { slug, visibility },
    });
    response.assertStatus(201, `create Channel #${slug}`);
    return response.json().channel;
  }

  async joinChannel(channelId) {
    const response = await this.post(`/api/channels/${encodeURIComponent(channelId)}/join`);
    response.assertStatus(200, `join Channel ${channelId}`);
    return response.json();
  }

  async addChannelMember(channelId, userId, { allowAlreadyMember = false } = {}) {
    const response = await this.post(`/api/channels/${encodeURIComponent(channelId)}/members`, {
      json: { userId },
    });
    if (allowAlreadyMember && response.status === 409) {
      return null;
    }
    response.assertStatus([200, 201], `add Member ${userId} to Channel ${channelId}`);
    return response.json();
  }

  async sendMessage(
    conversationId,
    { body, clientMessageId = crypto.randomUUID(), attachmentIds, expectedStatus = [200, 201] },
  ) {
    const payload = { body, clientMessageId };
    if (attachmentIds !== undefined) {
      payload.attachmentIds = attachmentIds;
    }
    const response = await this.post(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      { json: payload },
    );
    response.assertStatus(expectedStatus, `send Message in ${conversationId}`);
    return response.json().message;
  }

  async listMessages(conversationId, { limit, before, after, around } = {}) {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set("limit", String(limit));
    if (before !== undefined) params.set("before", String(before));
    if (after !== undefined) params.set("after", String(after));
    if (around !== undefined) params.set("around", String(around));
    const query = params.toString();
    const path = `/api/conversations/${encodeURIComponent(conversationId)}/messages${query ? `?${query}` : ""}`;
    const response = await this.get(path);
    response.assertStatus(200, `list Messages in ${conversationId}`);
    return response.json();
  }

  async deleteMessage(messageId) {
    const response = await this.delete(`/api/messages/${encodeURIComponent(messageId)}`);
    response.assertStatus(200, `delete Message ${messageId}`);
    return response.json();
  }

  async sendReply(
    conversationId,
    rootMessageId,
    { body, clientMessageId = crypto.randomUUID(), attachmentIds, expectedStatus = [200, 201] },
  ) {
    const payload = { body, clientMessageId };
    if (attachmentIds !== undefined) {
      payload.attachmentIds = attachmentIds;
    }
    const response = await this.post(
      `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}/replies`,
      { json: payload },
    );
    response.assertStatus(expectedStatus, `send Thread Reply on ${rootMessageId}`);
    return response.json().message;
  }

  async getThread(conversationId, rootMessageId) {
    const response = await this.get(
      `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}`,
    );
    response.assertStatus(200, `GET Thread ${rootMessageId}`);
    return response.json();
  }

  async sendDm(
    participantUserId,
    { body, clientMessageId = crypto.randomUUID(), attachmentIds, expectedStatus = [200, 201] },
  ) {
    const payload = { body, clientMessageId };
    if (attachmentIds !== undefined) {
      payload.attachmentIds = attachmentIds;
    }
    const response = await this.post(`/api/dm/${encodeURIComponent(participantUserId)}/messages`, {
      json: payload,
    });
    response.assertStatus(expectedStatus, `send DM to ${participantUserId}`);
    return response.json();
  }

  async addReaction(messageId, emoji) {
    const response = await this.post(`/api/messages/${encodeURIComponent(messageId)}/reactions`, {
      json: { emoji },
    });
    response.assertStatus(200, `add Reaction ${emoji} to ${messageId}`);
    return response.json();
  }

  async removeReaction(messageId, emoji) {
    const response = await this.delete(
      `/api/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
    );
    response.assertStatus(200, `remove Reaction ${emoji} from ${messageId}`);
    return response.json();
  }

  async markConversationRead(conversationId, { sequence } = {}) {
    const payload = sequence === undefined ? {} : { sequence };
    const response = await this.post(
      `/api/conversations/${encodeURIComponent(conversationId)}/read`,
      { json: payload },
    );
    response.assertStatus(200, `mark Conversation ${conversationId} read`);
    return response.json();
  }

  async markThreadRead(conversationId, rootMessageId, { sequence } = {}) {
    const payload = sequence === undefined ? {} : { sequence };
    const response = await this.post(
      `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}/read`,
      { json: payload },
    );
    response.assertStatus(200, `mark Thread ${rootMessageId} read`);
    return response.json();
  }

  async listMentions() {
    const response = await this.get("/api/mentions");
    response.assertStatus(200, "GET /api/mentions");
    return response.json().mentions ?? [];
  }

  async searchMessages(queryOrOptions, options = {}) {
    const { q, limit, before } =
      typeof queryOrOptions === "string"
        ? { q: queryOrOptions, ...options }
        : (queryOrOptions ?? {});
    const params = new URLSearchParams();
    if (q !== undefined) params.set("q", String(q));
    if (limit !== undefined) params.set("limit", String(limit));
    if (before !== undefined) params.set("before", String(before));
    const queryString = params.toString();
    const response = await this.get(`/api/search${queryString ? `?${queryString}` : ""}`);
    response.assertStatus(200, `GET /api/search (${q ?? ""})`);
    return response.json();
  }

  async updateChannelTopic(channelId, topic) {
    const response = await this.patch(`/api/channels/${encodeURIComponent(channelId)}/topic`, {
      json: { topic },
    });
    response.assertStatus(200, `update Channel topic for ${channelId}`);
    return response.json().channel;
  }

  async listPins(conversationId) {
    const response = await this.get(`/api/conversations/${encodeURIComponent(conversationId)}/pins`);
    response.assertStatus(200, `list Pins in ${conversationId}`);
    return response.json().pins ?? [];
  }

  async pinMessage(conversationId, messageId, { expectedStatus = [200, 201] } = {}) {
    const response = await this.post(
      `/api/conversations/${encodeURIComponent(conversationId)}/pins`,
      { json: { messageId } },
    );
    response.assertStatus(expectedStatus, `pin Message ${messageId} in ${conversationId}`);
    return response.json();
  }

  async unpinMessage(conversationId, messageId) {
    const response = await this.delete(
      `/api/conversations/${encodeURIComponent(conversationId)}/pins/${encodeURIComponent(messageId)}`,
    );
    response.assertStatus(200, `unpin Message ${messageId} in ${conversationId}`);
    return response.json();
  }

  async setNotificationPreference(conversationId, level) {
    const response = await this.put(
      `/api/conversations/${encodeURIComponent(conversationId)}/notifications`,
      { json: { level } },
    );
    response.assertStatus(200, `set Notification preference ${level} on ${conversationId}`);
    return response.json();
  }

  async uploadAttachment({
    bytes,
    filename,
    encodedFilename,
    contentType = "application/octet-stream",
  }) {
    const headerFilename = encodedFilename ?? encodeURIComponent(filename);
    const response = await this.post("/api/attachments", {
      body: bytes,
      headers: {
        "Content-Type": contentType,
        "X-Confab-Filename": headerFilename,
      },
    });
    response.assertStatus(201, `upload Attachment ${filename ?? headerFilename}`);
    return response.json();
  }

  downloadAttachment(attachmentId, options) {
    return this.get(`/api/attachments/${encodeURIComponent(attachmentId)}`, options);
  }

  async uploadAvatar(bytes, { contentType = "image/png" } = {}) {
    const response = await this.put("/api/auth/me/avatar", {
      body: bytes,
      headers: { "Content-Type": contentType },
    });
    response.assertStatus(200, "upload User Avatar");
    return response.json();
  }

  async removeAvatar() {
    const response = await this.delete("/api/auth/me/avatar");
    response.assertStatus(200, "remove User Avatar");
    return response.json();
  }

  downloadAvatar(avatarIdOrUrl, options) {
    const targetPath = String(avatarIdOrUrl).startsWith("/")
      ? String(avatarIdOrUrl)
      : `/api/avatars/${encodeURIComponent(String(avatarIdOrUrl))}`;
    return this.get(targetPath, options);
  }

  async addCustomEmoji(name, bytes) {
    const response = await this.post(`/api/custom-emoji?name=${encodeURIComponent(name)}`, {
      body: bytes,
      headers: { "Content-Type": "image/png" },
    });
    response.assertStatus(201, "add a Custom emoji");
    return response.json().customEmoji;
  }

  async removeCustomEmoji(emojiId) {
    const response = await this.delete(`/api/custom-emoji/${encodeURIComponent(emojiId)}`);
    response.assertStatus(200, "remove a Custom emoji");
  }

  async listCustomEmoji() {
    const response = await this.get("/api/custom-emoji");
    response.assertStatus(200, "list the Custom emoji");
    return response.json().customEmoji;
  }

  downloadCustomEmoji(emojiId, options) {
    return this.get(`/api/custom-emoji/${encodeURIComponent(emojiId)}`, options);
  }
}

export function createStackClient(options) {
  return new StackClient(options);
}
