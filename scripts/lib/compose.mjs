// Strict in-memory Docker Compose YAML parser and structural validator.
//
// This module has no filesystem, process, or Docker dependencies so backup
// restores can verify Compose files completely in memory before touching disk,
// and unit tests can exercise every rejection rule directly.

import { COMPOSE_PROJECT_NAME_PATTERN, isValidComposeProjectName } from "./backup.mjs";

const ALLOWED_COMPOSE_TOP_LEVEL_KEYS = new Set(["name", "services", "networks", "volumes"]);
const EXPECTED_COMPOSE_SERVICES = Object.freeze(["caddy", "workerd"]);
const ALLOWED_WORKERD_RAW_KEYS = new Set([
  "build",
  "image",
  "restart",
  "user",
  "read_only",
  "cap_drop",
  "security_opt",
  "stop_grace_period",
  "expose",
  "volumes",
  "networks",
  "mem_limit",
  "pids_limit",
]);
const ALLOWED_WORKERD_RENDERED_KEYS = new Set([
  ...ALLOWED_WORKERD_RAW_KEYS,
  "command",
  "entrypoint",
]);
const ALLOWED_CADDY_RAW_KEYS = new Set([
  "image",
  "restart",
  "read_only",
  "cap_drop",
  "cap_add",
  "security_opt",
  "stop_grace_period",
  "depends_on",
  "env_file",
  "environment",
  "ports",
  "volumes",
  "networks",
  "user",
  "sysctls",
  "mem_limit",
  "pids_limit",
]);
const ALLOWED_CADDY_RENDERED_KEYS = new Set([
  ...ALLOWED_CADDY_RAW_KEYS,
  "command",
  "entrypoint",
]);
const ALLOWED_WORKERD_BUILD_KEYS = new Set(["context", "dockerfile"]);
const ALLOWED_COMPOSE_NETWORK_NAMES = new Set(["backend", "edge"]);
const ALLOWED_COMPOSE_NETWORK_KEYS = new Set(["name", "driver", "internal", "ipam"]);
const ALLOWED_COMPOSE_PORT_OBJECT_KEYS = new Set([
  "mode",
  "host_ip",
  "target",
  "published",
  "protocol",
  "app_protocol",
]);
const APPROVED_CADDY_PORT_BINDINGS = new Set(["80/tcp", "443/tcp", "443/udp"]);
// A compose.yaml from before Caddy lost `env_file` (an old snapshot brings
// one back) folds the whole env file into Caddy's rendered environment, so
// this must admit every setting env/production.env.example documents;
// test/unit/backup.test.ts fails when one is added there and not here.
const APPROVED_RENDERED_CADDY_ENV_KEY_PATTERN =
  /^(?:APP_URL|ENVIRONMENT|COMPOSE_FILE|TRUST_PROXY_CLIENT_IP|SESSION_COOKIE_SECURE|MAX_WEBSOCKETS_PER_USER|MAIL_FROM|PUSH_NOTIFICATIONS|PUSH_EXTRA_HOSTS|LINK_PREVIEWS|LINK_PREVIEW_EXTRA_HOSTS|SMTP_(?:HOST|PORT|SECURITY|USERNAME|PASSWORD)|BACKUP_STATUS_TOKEN_SHA256|TURN_OFF_TWO_FACTOR_FOR|CONFAB_[A-Z0-9_]+|ATTACHMENT_[A-Z0-9_]+|AVATAR_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_RATE_LIMIT_(?:MAX|WINDOW_SECONDS))$/;
const ALLOWED_RESTART_POLICIES = new Set(["unless-stopped", "always", "on-failure", "no"]);
const PINNED_CADDY_IMAGE_PATTERN =
  /^caddy:[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-f]{64})?$/;
const PINNED_IMAGE_TAG_OR_DIGEST_PATTERN =
  /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})(?:@sha256:[0-9a-f]{64})?$/;
const APPROVED_RAW_ENV_SOURCES = new Set([
  "${CONFAB_ENV_FILE:-./env/production.env}",
  "${CONFAB_ENV_FILE}",
  "./env/production.env",
  "env/production.env",
]);
// Caddy's raw `environment` may hold only these two settings, each a Compose
// interpolation of the same name (optionally with a `:?` error message, never a
// `:-` default), so the rest of the env file (SMTP_PASSWORD) never reaches the
// Caddy container.
const CADDY_RAW_ENV_VALUE_PATTERNS = new Map([
  ["CONFAB_DOMAIN", /^\$\{CONFAB_DOMAIN(?::\?[^${}]*)?\}$/],
  ["CONFAB_ACME_EMAIL", /^\$\{CONFAB_ACME_EMAIL(?::\?[^${}]*)?\}$/],
]);
const APPROVED_RAW_CADDYFILE_SOURCES = new Set(["./docker/Caddyfile", "docker/Caddyfile"]);
// Every named volume belongs to one service at one target, so Caddy can never
// mount workerd's database and attachment store (or workerd Caddy's state).
const WORKERD_VOLUME_MOUNTS = new Map([["/data", "data"]]);
const CADDY_VOLUME_MOUNTS = new Map([
  ["/data", "proxy-data"],
  ["/config", "proxy-config"],
]);
// Where Caddy kept its state while it ran as root (hasContainerLimits).
const OLDER_CADDY_VOLUME_MOUNTS = new Map([
  ["/data", "caddy-data"],
  ["/config", "caddy-config"],
]);
const CADDY_USER = "65533:65533";
const UNPRIVILEGED_PORT_SYSCTL = "net.ipv4.ip_unprivileged_port_start";
const MAX_PIDS_LIMIT = 1024;
// The setting an operator changes each memory limit with. In the raw file the
// limit is that interpolation, with a default that is not 0 (no limit).
const RAW_MEMORY_LIMIT_PATTERNS = Object.freeze({
  workerd: /^\$\{CONFAB_WORKERD_MEMORY:-[1-9]\d*[mg]\}$/,
  caddy: /^\$\{CONFAB_CADDY_MEMORY:-[1-9]\d*[mg]\}$/,
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeAbsoluteConfigPath(value) {
  if (typeof value !== "string" || value.length < 2 || value.length > 4096) {
    return false;
  }
  if (value.includes("\0") || !value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  const segments = value.split("/");
  return segments.every((segment) => segment !== ".." && segment !== ".");
}

// Assigning `__proto__` on a plain object replaces its prototype instead of
// adding a key, so the key would vanish before any validator saw it.
function assertSafeMappingKey(key, lineNo) {
  if (key === "__proto__") {
    throw new Error(`Unsupported mapping key "__proto__" in Compose YAML at line ${lineNo}.`);
  }
}

function stripYamlInlineComment(text) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i).trimEnd();
    }
  }
  if (inSingle || inDouble) {
    throw new Error("Unterminated quoted string in Compose YAML.");
  }
  return text.trimEnd();
}

function assertNoForbiddenYamlConstruct(raw, lineNo) {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return;
  }
  if (trimmed.startsWith("&") || trimmed.startsWith("*") || trimmed.startsWith("!")) {
    throw new Error(`Unsupported YAML anchor, alias, or tag at line ${lineNo}.`);
  }
  if (/^[|>][+-]?\d*$/.test(trimmed)) {
    throw new Error(`Unsupported YAML block scalar at line ${lineNo}.`);
  }
}

function parseYamlQuotedString(text, start, quote, lineNo) {
  let out = "";
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return { value: out, end: i + 1 };
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) {
        throw new Error(`Unterminated escape in double-quoted string at line ${lineNo}.`);
      }
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"' || next === "\\" || next === "/") out += next;
      else out += next;
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value: out, end: i + 1 };
    }
    out += ch;
    i += 1;
  }
  throw new Error(`Unterminated quoted string at line ${lineNo}.`);
}

function parseYamlPlainScalar(raw, lineNo) {
  const trimmed = raw.trim();
  assertNoForbiddenYamlConstruct(trimmed, lineNo);
  if (trimmed === "" || trimmed === "null" || trimmed === "~") {
    return null;
  }
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

function parseYamlFlow(text, start, lineNo) {
  let pos = start;
  const skipWs = () => {
    while (pos < text.length && text[pos] === " ") {
      pos += 1;
    }
  };
  const parseValue = () => {
    skipWs();
    if (pos >= text.length) {
      throw new Error(`Unexpected end of flow collection at line ${lineNo}.`);
    }
    const ch = text[pos];
    if (ch === "{") {
      pos += 1;
      const obj = {};
      skipWs();
      if (text[pos] === "}") {
        pos += 1;
        return obj;
      }
      for (;;) {
        skipWs();
        let key;
        if (text[pos] === '"' || text[pos] === "'") {
          const parsedKey = parseYamlQuotedString(text, pos, text[pos], lineNo);
          key = parsedKey.value;
          pos = parsedKey.end;
        } else {
          const keyStart = pos;
          while (pos < text.length && text[pos] !== ":" && text[pos] !== "," && text[pos] !== "}") {
            pos += 1;
          }
          key = text.slice(keyStart, pos).trim();
        }
        if (key === "" || key === "<<") {
          throw new Error(`Invalid or unsupported flow mapping key ${JSON.stringify(key)} at line ${lineNo}.`);
        }
        assertSafeMappingKey(key, lineNo);
        skipWs();
        if (text[pos] !== ":") {
          throw new Error(`Expected ":" in flow mapping at line ${lineNo}.`);
        }
        pos += 1;
        const val = parseValue();
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          throw new Error(`Duplicate key ${JSON.stringify(key)} in Compose YAML at line ${lineNo}.`);
        }
        obj[key] = val;
        skipWs();
        if (text[pos] === ",") {
          pos += 1;
          skipWs();
          if (text[pos] === "}") {
            pos += 1;
            return obj;
          }
          continue;
        }
        if (text[pos] === "}") {
          pos += 1;
          return obj;
        }
        throw new Error(`Expected "," or "}" in flow mapping at line ${lineNo}.`);
      }
    }
    if (ch === "[") {
      pos += 1;
      const arr = [];
      skipWs();
      if (text[pos] === "]") {
        pos += 1;
        return arr;
      }
      for (;;) {
        arr.push(parseValue());
        skipWs();
        if (text[pos] === ",") {
          pos += 1;
          skipWs();
          if (text[pos] === "]") {
            pos += 1;
            return arr;
          }
          continue;
        }
        if (text[pos] === "]") {
          pos += 1;
          return arr;
        }
        throw new Error(`Expected "," or "]" in flow sequence at line ${lineNo}.`);
      }
    }
    if (ch === '"' || ch === "'") {
      const parsed = parseYamlQuotedString(text, pos, ch, lineNo);
      pos = parsed.end;
      return parsed.value;
    }
    const tokenStart = pos;
    while (pos < text.length && text[pos] !== "," && text[pos] !== "}" && text[pos] !== "]") {
      pos += 1;
    }
    return parseYamlPlainScalar(text.slice(tokenStart, pos), lineNo);
  };

  const value = parseValue();
  skipWs();
  if (pos !== text.length) {
    throw new Error(`Unexpected trailing characters in flow collection at line ${lineNo}.`);
  }
  return value;
}

function parseYamlInlineValue(raw, lineNo) {
  const trimmed = raw.trim();
  assertNoForbiddenYamlConstruct(trimmed, lineNo);
  if (trimmed === "") {
    return null;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return parseYamlFlow(trimmed, 0, lineNo);
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const parsed = parseYamlQuotedString(trimmed, 0, trimmed[0], lineNo);
    if (parsed.end !== trimmed.length) {
      throw new Error(`Unexpected trailing characters after quoted value at line ${lineNo}.`);
    }
    return parsed.value;
  }
  return parseYamlPlainScalar(trimmed, lineNo);
}

/** Splits a YAML mapping entry (`key: value` or `key:`) outside quotes/flow brackets; returns null if not a mapping entry. */
function splitYamlMappingEntry(text, lineNo) {
  let key;
  let colonPos = -1;
  if (text.startsWith('"') || text.startsWith("'")) {
    const parsed = parseYamlQuotedString(text, 0, text[0], lineNo);
    let cursor = parsed.end;
    while (cursor < text.length && text[cursor] === " ") {
      cursor += 1;
    }
    if (text[cursor] !== ":" || (cursor + 1 < text.length && text[cursor + 1] !== " ")) {
      return null;
    }
    key = parsed.value;
    colonPos = cursor;
  } else {
    let braceDepth = 0;
    let bracketDepth = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === ":" && braceDepth === 0 && bracketDepth === 0) {
        if (i + 1 === text.length || text[i + 1] === " ") {
          colonPos = i;
          break;
        }
      }
    }
    if (colonPos === -1) {
      return null;
    }
    key = text.slice(0, colonPos).trim();
  }
  if (key === "") {
    throw new Error(`Empty mapping key in Compose YAML at line ${lineNo}.`);
  }
  if (key === "<<") {
    throw new Error(`Unsupported YAML merge key "<<" at line ${lineNo}.`);
  }
  assertSafeMappingKey(key, lineNo);
  if (key.startsWith("&") || key.startsWith("*") || key.startsWith("!") || key.startsWith("?")) {
    throw new Error(`Unsupported YAML key syntax ${JSON.stringify(key)} at line ${lineNo}.`);
  }
  const rest = text.slice(colonPos + 1).trim();
  return { key, rest };
}

/**
 * Parses a strict, safe subset of Docker Compose YAML in memory without
 * external dependencies. Rejects YAML anchors, aliases, merge keys, custom
 * tags, multi-document streams, block scalars, duplicate keys, and malformed
 * indentation so parser differentials against Docker Compose fail closed.
 */
export function parseComposeYaml(text) {
  if (typeof text !== "string" || text.includes("\0")) {
    throw new Error("Compose YAML must be a valid string without NUL bytes.");
  }
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = rawLines[i];
    let indent = 0;
    while (indent < rawLine.length && rawLine[indent] === " ") {
      indent += 1;
    }
    if (rawLine[indent] === "\t") {
      throw new Error(`Tabs are not permitted for indentation in Compose YAML at line ${lineNo}.`);
    }
    const content = stripYamlInlineComment(rawLine.slice(indent));
    if (content === "") {
      continue;
    }
    if (indent === 0 && (content === "---" || content === "..." || content.startsWith("%"))) {
      throw new Error(`Unsupported YAML document marker or directive ${JSON.stringify(content)} at line ${lineNo}.`);
    }
    if (content === "?" || content.startsWith("? ")) {
      throw new Error(`Unsupported YAML explicit key syntax at line ${lineNo}.`);
    }
    lines.push({ lineNo, indent, content });
  }
  if (lines.length === 0) {
    throw new Error("Compose YAML is empty.");
  }

  let cursor = 0;

  const isSequenceLine = (line) => line.content === "-" || line.content.startsWith("- ");

  const parseBlock = (expectedIndent) => {
    const first = lines[cursor];
    if (first === undefined || first.indent < expectedIndent) {
      return null;
    }
    if (first.indent !== expectedIndent) {
      throw new Error(`Unexpected indentation at line ${first.lineNo}.`);
    }
    if (isSequenceLine(first)) {
      return parseSequence(expectedIndent);
    }
    return parseMapping(expectedIndent);
  };

  const parseSequence = (seqIndent) => {
    const items = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent < seqIndent) {
        break;
      }
      if (line.indent > seqIndent) {
        throw new Error(`Unexpected indentation in sequence at line ${line.lineNo}.`);
      }
      if (!isSequenceLine(line)) {
        break;
      }
      cursor += 1;
      const afterDashRaw = line.content.slice(1);
      let extraSpaces = 0;
      while (extraSpaces < afterDashRaw.length && afterDashRaw[extraSpaces] === " ") {
        extraSpaces += 1;
      }
      const afterDash = afterDashRaw.slice(extraSpaces);
      if (afterDash === "") {
        const next = lines[cursor];
        if (next !== undefined && next.indent > seqIndent) {
          items.push(parseBlock(next.indent));
        } else {
          items.push(null);
        }
        continue;
      }
      const entry =
        afterDash.startsWith("{") || afterDash.startsWith("[")
          ? null
          : splitYamlMappingEntry(afterDash, line.lineNo);
      if (entry !== null) {
        const mapIndent = seqIndent + 1 + extraSpaces;
        const obj = {};
        if (entry.rest !== "") {
          obj[entry.key] = parseYamlInlineValue(entry.rest, line.lineNo);
        } else {
          const next = lines[cursor];
          if (next !== undefined && next.indent > mapIndent) {
            obj[entry.key] = parseBlock(next.indent);
          } else if (next !== undefined && next.indent === mapIndent && isSequenceLine(next)) {
            obj[entry.key] = parseSequence(mapIndent);
          } else {
            obj[entry.key] = null;
          }
        }
        parseMappingEntriesInto(obj, mapIndent);
        items.push(obj);
      } else {
        items.push(parseYamlInlineValue(afterDash, line.lineNo));
      }
    }
    return items;
  };

  const parseMappingEntriesInto = (obj, mapIndent) => {
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent < mapIndent) {
        break;
      }
      if (line.indent > mapIndent) {
        throw new Error(`Unexpected indentation in mapping at line ${line.lineNo}.`);
      }
      if (isSequenceLine(line)) {
        break;
      }
      const entry = splitYamlMappingEntry(line.content, line.lineNo);
      if (entry === null) {
        throw new Error(`Expected a YAML mapping entry at line ${line.lineNo}.`);
      }
      if (Object.prototype.hasOwnProperty.call(obj, entry.key)) {
        throw new Error(`Duplicate key ${JSON.stringify(entry.key)} in Compose YAML at line ${line.lineNo}.`);
      }
      cursor += 1;
      if (entry.rest !== "") {
        obj[entry.key] = parseYamlInlineValue(entry.rest, line.lineNo);
      } else {
        const next = lines[cursor];
        if (next !== undefined && next.indent > mapIndent) {
          obj[entry.key] = parseBlock(next.indent);
        } else if (next !== undefined && next.indent === mapIndent && isSequenceLine(next)) {
          obj[entry.key] = parseSequence(mapIndent);
        } else {
          obj[entry.key] = null;
        }
      }
    }
  };

  const parseMapping = (mapIndent) => {
    const obj = {};
    parseMappingEntriesInto(obj, mapIndent);
    return obj;
  };

  const root = parseBlock(lines[0].indent);
  if (cursor < lines.length) {
    throw new Error(`Unexpected trailing content in Compose YAML at line ${lines[cursor].lineNo}.`);
  }
  if (!isPlainObject(root)) {
    throw new Error("Compose YAML root must be a mapping object.");
  }
  return root;
}

function isPinnedWorkerdImageRef(ref) {
  if (typeof ref !== "string" || ref.length === 0 || /\s/.test(ref) || ref.includes("${")) {
    return false;
  }
  if (!PINNED_IMAGE_TAG_OR_DIGEST_PATTERN.test(ref)) {
    return false;
  }
  if (/:latest(?:@|$)/i.test(ref)) {
    return false;
  }
  return true;
}

function isPinnedCaddyImageRef(ref) {
  if (typeof ref !== "string" || ref.length === 0 || /\s/.test(ref) || ref.includes("${")) {
    return false;
  }
  return PINNED_CADDY_IMAGE_PATTERN.test(ref);
}

function normalizeComposeVolumeEntry(entry, serviceName, index, problems) {
  if (typeof entry === "string") {
    const parts = entry.split(":");
    if (parts.length < 2 || parts.length > 3) {
      problems.push(`services.${serviceName}.volumes[${index}] has unsupported short volume syntax ${JSON.stringify(entry)}.`);
      return null;
    }
    const [source, target, rawMode] = parts;
    const isBind =
      source.startsWith("/") ||
      source.startsWith("./") ||
      source.startsWith("../") ||
      source.startsWith("${") ||
      source.includes("/");
    const modeTokens = rawMode ? rawMode.split(",") : [];
    const readOnly = modeTokens.includes("ro");
    const badModes = modeTokens.filter((token) => token !== "ro" && token !== "rw");
    if (badModes.length > 0) {
      problems.push(
        `services.${serviceName}.volumes[${index}] uses unapproved mount flags ${JSON.stringify(badModes.join(","))}.`,
      );
    }
    return { type: isBind ? "bind" : "volume", source, target, readOnly };
  }
  if (isPlainObject(entry)) {
    if (entry.type !== "volume" && entry.type !== "bind") {
      problems.push(
        `services.${serviceName}.volumes[${index}].type must be "volume" or "bind"; found ${JSON.stringify(entry.type)}.`,
      );
      return null;
    }
    if (typeof entry.source !== "string" || entry.source.length === 0) {
      problems.push(`services.${serviceName}.volumes[${index}].source must be a non-empty string.`);
      return null;
    }
    if (typeof entry.target !== "string" || entry.target.length === 0) {
      problems.push(`services.${serviceName}.volumes[${index}].target must be a non-empty string.`);
      return null;
    }
    if (!longVolumeEntryHasApprovedOptions(entry)) {
      problems.push(
        `services.${serviceName}.volumes[${index}] may set only type, source, target, read_only, and the empty ${entry.type} options Compose renders for the short syntax ` +
          `(bind: create_host_path only); found ${JSON.stringify(entry)}.`,
      );
      return null;
    }
    return {
      type: entry.type,
      source: entry.source,
      target: entry.target,
      readOnly: entry.read_only === true,
    };
  }
  problems.push(`services.${serviceName}.volumes[${index}] must be a volume string or object.`);
  return null;
}

const LONG_VOLUME_ENTRY_KEYS = new Set(["type", "source", "target", "read_only", "bind", "volume"]);

// Compose renders a short-syntax entry with an empty `volume: {}` or
// `bind: {}`, and some versions with `bind: {create_host_path: true}`. Any
// other sub-option (subpath, nocopy, propagation, selinux, consistency, ...)
// is outside the approved shape.
function longVolumeEntryHasApprovedOptions(entry) {
  if (!Object.keys(entry).every((key) => LONG_VOLUME_ENTRY_KEYS.has(key))) {
    return false;
  }
  const options = entry.type === "bind" ? entry.bind : entry.volume;
  const otherOptions = entry.type === "bind" ? entry.volume : entry.bind;
  if (otherOptions !== undefined) {
    return false;
  }
  if (options === undefined || options === null) {
    return true;
  }
  if (!isPlainObject(options)) {
    return false;
  }
  return Object.entries(options).every(
    ([key, value]) => entry.type === "bind" && key === "create_host_path" && typeof value === "boolean",
  );
}

/** True when `vol` is the one named volume `mounts` gives this service at this target. */
function isOwnNamedVolume(serviceName, vol, mounts, problems) {
  const expected = mounts.get(vol.target);
  if (vol.type !== "volume" || vol.source !== expected) {
    problems.push(
      `services.${serviceName} ${vol.target} mount must be the named volume ${JSON.stringify(expected)}; found ${vol.type} ${JSON.stringify(vol.source)}.`,
    );
    return false;
  }
  return true;
}

/**
 * Compose names a project's volume or network `<project>_<key>`. Any other
 * `name:` points the key at a different Docker object, such as another
 * project's volume or workerd's own data volume under a Caddy key.
 */
function checkResourceName(kind, key, definition, projectName, problems) {
  if (!isPlainObject(definition) || definition.name === undefined) {
    return;
  }
  const expected = typeof projectName === "string" ? `${projectName}_${key}` : null;
  if (definition.name !== expected) {
    problems.push(
      `${kind}.${key}.name must be left to Compose${expected === null ? "" : ` (${JSON.stringify(expected)})`}; found ${JSON.stringify(definition.name)}.`,
    );
  }
}

function matchesExpectedPath(source, expected) {
  const candidates = Array.isArray(expected) ? expected : [expected];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) {
      continue;
    }
    if (candidate.startsWith("/")) {
      if (source === candidate) {
        return true;
      }
    } else if (source.endsWith(`/${candidate}`)) {
      return true;
    }
  }
  return false;
}

function isApprovedEnvSource(source, { mode, expectedEnvFile }) {
  if (typeof source !== "string" || source.length === 0) {
    return false;
  }
  if (mode === "raw") {
    return APPROVED_RAW_ENV_SOURCES.has(source);
  }
  if (!isSafeAbsoluteConfigPath(source)) {
    return false;
  }
  if (
    expectedEnvFile !== undefined &&
    expectedEnvFile !== null &&
    (typeof expectedEnvFile === "string" ? expectedEnvFile.length > 0 : expectedEnvFile.length > 0)
  ) {
    return matchesExpectedPath(source, expectedEnvFile);
  }
  return true;
}

function isApprovedCaddyfileSource(source, { mode, expectedCaddyfile }) {
  if (typeof source !== "string" || source.length === 0) {
    return false;
  }
  if (mode === "raw") {
    return APPROVED_RAW_CADDYFILE_SOURCES.has(source);
  }
  if (!isSafeAbsoluteConfigPath(source)) {
    return false;
  }
  if (
    expectedCaddyfile !== undefined &&
    expectedCaddyfile !== null &&
    (typeof expectedCaddyfile === "string" ? expectedCaddyfile.length > 0 : expectedCaddyfile.length > 0)
  ) {
    return matchesExpectedPath(source, expectedCaddyfile);
  }
  return source.endsWith("/docker/Caddyfile");
}

function validateComposeServiceCommon(serviceName, service, allowedKeys, mode, problems) {
  if (!isPlainObject(service)) {
    problems.push(`services.${serviceName} must be an object.`);
    return false;
  }
  for (const key of Object.keys(service)) {
    if (!allowedKeys.has(key)) {
      problems.push(`services.${serviceName} contains unapproved key ${JSON.stringify(key)}.`);
      continue;
    }
    if (mode === "rendered" && (key === "command" || key === "entrypoint") && service[key] !== null) {
      problems.push(`services.${serviceName} must not set ${key}.`);
    }
  }
  if (service.restart !== undefined && (typeof service.restart !== "string" || !ALLOWED_RESTART_POLICIES.has(service.restart))) {
    problems.push(`services.${serviceName}.restart ${JSON.stringify(service.restart)} is not an approved restart policy.`);
  }
  if (service.read_only !== true) {
    problems.push(`services.${serviceName} must set read_only: true.`);
  }
  if (
    !Array.isArray(service.cap_drop) ||
    !service.cap_drop.some((cap) => typeof cap === "string" && cap.replace(/^CAP_/i, "").toUpperCase() === "ALL")
  ) {
    problems.push(`services.${serviceName} must drop ALL capabilities (cap_drop: [ALL]).`);
  }
  if (!Array.isArray(service.security_opt) || service.security_opt.length === 0) {
    problems.push(
      `services.${serviceName}.security_opt must include "no-new-privileges:true" (or "no-new-privileges").`,
    );
  } else {
    let hasNoNewPrivileges = false;
    for (const opt of service.security_opt) {
      if (
        typeof opt !== "string" ||
        (opt !== "no-new-privileges:true" && opt !== "no-new-privileges")
      ) {
        problems.push(
          `services.${serviceName}.security_opt contains unapproved option ${JSON.stringify(opt)}.`,
        );
      } else {
        hasNoNewPrivileges = true;
      }
    }
    if (!hasNoNewPrivileges) {
      problems.push(
        `services.${serviceName}.security_opt must include "no-new-privileges:true" (or "no-new-privileges").`,
      );
    }
  }
  return true;
}

/**
 * True unless the configuration has none of the settings of rule S14 that
 * compose.yaml gained together: Caddy's own account, volumes and sysctl, and
 * both containers' limits. A snapshot from before them has none and still
 * restores. One that has any must have all, so no single one can be dropped.
 */
export function hasContainerLimits(compose) {
  const { workerd, caddy } = compose.services;
  return (
    [workerd, caddy].some((service) =>
      ["mem_limit", "pids_limit", "sysctls"].some((key) => isPlainObject(service) && service[key] !== undefined),
    ) ||
    (isPlainObject(caddy) && caddy.user !== undefined) ||
    [...CADDY_VOLUME_MOUNTS.values()].some((name) => isPlainObject(compose.volumes) && Object.hasOwn(compose.volumes, name))
  );
}

function validateContainerLimits(serviceName, service, mode, problems) {
  const pids = service.pids_limit;
  if (!Number.isInteger(pids) || pids < 1 || pids > MAX_PIDS_LIMIT) {
    problems.push(`services.${serviceName}.pids_limit must be a whole number from 1 to ${MAX_PIDS_LIMIT}; found ${JSON.stringify(pids)}.`);
  }
  const setting = `CONFAB_${serviceName.toUpperCase()}_MEMORY`;
  // Compose renders bytes, and drops a limit of 0.
  const pattern = mode === "raw" ? RAW_MEMORY_LIMIT_PATTERNS[serviceName] : /^[1-9]\d*$/;
  if (!pattern.test(String(service.mem_limit))) {
    problems.push(
      `services.${serviceName} must have a memory limit, set with ${setting} (a number with m or g, never 0); found ${JSON.stringify(service.mem_limit)}.`,
    );
  }
}

/** Caddy as compose.yaml runs it now: no root, no capability, and the one sysctl that lets it bind 80 and 443. */
function validateUnprivilegedCaddy(caddy, problems) {
  if (caddy.user !== CADDY_USER) {
    problems.push(`services.caddy.user must be ${JSON.stringify(CADDY_USER)}; found ${JSON.stringify(caddy.user)}.`);
  }
  if (caddy.cap_add !== undefined) {
    problems.push(`services.caddy.cap_add must be absent; found ${JSON.stringify(caddy.cap_add)}.`);
  }
  const sysctls = isPlainObject(caddy.sysctls) ? Object.entries(caddy.sysctls) : [];
  if (sysctls.length !== 1 || sysctls[0][0] !== UNPRIVILEGED_PORT_SYSCTL || String(sysctls[0][1]) !== "0") {
    problems.push(`services.caddy.sysctls must set only ${UNPRIVILEGED_PORT_SYSCTL} to 0; found ${JSON.stringify(caddy.sysctls)}.`);
  }
  if (typeof caddy.image === "string" && !caddy.image.includes("@sha256:")) {
    problems.push(`services.caddy.image must be pinned by digest; found ${JSON.stringify(caddy.image)}.`);
  }
}

function validateRenderedCaddyEnvironment(environment, problems) {
  if (environment === undefined) {
    return;
  }
  if (!isPlainObject(environment)) {
    problems.push("services.caddy.environment must be an object of approved Confab variables when expanded by Compose.");
    return;
  }
  for (const [key, value] of Object.entries(environment)) {
    if (!APPROVED_RENDERED_CADDY_ENV_KEY_PATTERN.test(key)) {
      problems.push(`services.caddy.environment contains unapproved variable ${JSON.stringify(key)}.`);
    }
    if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      problems.push(`services.caddy.environment.${key} must be a scalar or null.`);
    }
  }
}

function validateRawCaddyEnvironment(environment, problems) {
  if (environment === undefined) {
    return;
  }
  if (!isPlainObject(environment)) {
    problems.push("services.caddy.environment must be an object.");
    return;
  }
  for (const [key, value] of Object.entries(environment)) {
    const pattern = CADDY_RAW_ENV_VALUE_PATTERNS.get(key);
    if (pattern === undefined) {
      problems.push(
        `services.caddy.environment may set only CONFAB_DOMAIN and CONFAB_ACME_EMAIL; found ${JSON.stringify(key)}.`,
      );
    } else if (typeof value !== "string" || !pattern.test(value)) {
      problems.push(
        `services.caddy.environment.${key} must be the Compose interpolation of ${key}; found ${JSON.stringify(value)}.`,
      );
    }
  }
}

function validateCaddyDependsOn(dependsOn, problems) {
  if (dependsOn === undefined) {
    return;
  }
  if (Array.isArray(dependsOn)) {
    if (dependsOn.some((dep) => dep !== "workerd")) {
      problems.push(`services.caddy.depends_on may reference only "workerd"; found ${JSON.stringify(dependsOn)}.`);
    }
    return;
  }
  if (isPlainObject(dependsOn)) {
    for (const key of Object.keys(dependsOn)) {
      if (key !== "workerd") {
        problems.push(`services.caddy.depends_on may reference only "workerd"; found ${JSON.stringify(key)}.`);
      }
    }
    return;
  }
  problems.push("services.caddy.depends_on must be an array or object.");
}

function validateComposeEnvFile(serviceName, envFile, options, problems) {
  if (envFile === undefined) {
    return;
  }
  const entries = Array.isArray(envFile) ? envFile : [envFile];
  for (const [index, entry] of entries.entries()) {
    const source =
      typeof entry === "string"
        ? entry
        : isPlainObject(entry) && typeof entry.path === "string"
          ? entry.path
          : null;
    if (source === null || !isApprovedEnvSource(source, options)) {
      problems.push(
        `services.${serviceName}.env_file[${index}] references an unapproved path ${JSON.stringify(source)}.`,
      );
    }
  }
}

function isValidIpv4(value) {
  if (typeof value !== "string") {
    return false;
  }
  const parts = value.split(".");
  if (parts.length !== 4) {
    return false;
  }
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidIpv6(value) {
  if (typeof value !== "string" || !value.includes(":") || !/^[0-9a-fA-F:]+$/.test(value)) {
    return false;
  }
  const doubleColonParts = value.split("::");
  if (doubleColonParts.length > 2) {
    return false;
  }
  const left = doubleColonParts[0] === "" ? [] : doubleColonParts[0].split(":");
  const right =
    doubleColonParts.length === 1 || doubleColonParts[1] === ""
      ? []
      : doubleColonParts[1].split(":");
  const groups = [...left, ...right];
  if (!groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) {
    return false;
  }
  if (doubleColonParts.length === 2) {
    return groups.length <= 7;
  }
  return groups.length === 8;
}

function isValidBindIp(value) {
  return isValidIpv4(value) || isValidIpv6(value);
}

function isApprovedRawPortBindHost(hostPart, targetPort) {
  if (hostPart === undefined || hostPart === "") {
    return true;
  }
  if (hostPart.startsWith("[") && hostPart.endsWith("]")) {
    return isValidIpv6(hostPart.slice(1, -1));
  }
  if (hostPart.startsWith("${") && hostPart.endsWith("}")) {
    const expectedVar = targetPort === 80 ? "CONFAB_HTTP_BIND" : "CONFAB_HTTPS_BIND";
    const inner = hostPart.slice(2, -1);
    if (inner === expectedVar) {
      return true;
    }
    if (inner.startsWith(`${expectedVar}:-`)) {
      const fallback = inner.slice(expectedVar.length + 2);
      const unbracketed =
        fallback.startsWith("[") && fallback.endsWith("]") ? fallback.slice(1, -1) : fallback;
      return isValidBindIp(unbracketed);
    }
    return false;
  }
  return isValidIpv4(hostPart);
}

function parseCaddyPortEntry(entry, mode, index, problems) {
  if (typeof entry === "string") {
    let base = entry;
    let protocol = "tcp";
    const slash = entry.lastIndexOf("/");
    if (slash !== -1) {
      protocol = entry.slice(slash + 1).toLowerCase();
      base = entry.slice(0, slash);
    }
    if (protocol !== "tcp" && protocol !== "udp") {
      problems.push(`services.caddy.ports[${index}] uses unapproved protocol ${JSON.stringify(protocol)}.`);
      return null;
    }
    const match = /^(?:(.+):)?(\d+):(\d+)$/.exec(base);
    if (match === null) {
      problems.push(`services.caddy.ports[${index}] has unapproved port syntax ${JSON.stringify(entry)}.`);
      return null;
    }
    const hostPart = match[1];
    const published = Number(match[2]);
    const target = Number(match[3]);
    const bindingKey = `${target}/${protocol}`;
    if (published !== target || !APPROVED_CADDY_PORT_BINDINGS.has(bindingKey)) {
      problems.push(
        `services.caddy.ports[${index}] (${JSON.stringify(entry)}) is not an approved HTTP/HTTPS port binding (80:80/tcp, 443:443/tcp, 443:443/udp).`,
      );
      return null;
    }
    if (mode === "rendered") {
      if (hostPart !== undefined && hostPart !== "") {
        const unbracketed =
          hostPart.startsWith("[") && hostPart.endsWith("]") ? hostPart.slice(1, -1) : hostPart;
        if (!isValidBindIp(unbracketed)) {
          problems.push(
            `services.caddy.ports[${index}] uses invalid bind address ${JSON.stringify(hostPart)}.`,
          );
          return null;
        }
      }
    } else if (!isApprovedRawPortBindHost(hostPart, target)) {
      problems.push(
        `services.caddy.ports[${index}] uses unapproved bind address ${JSON.stringify(hostPart)}.`,
      );
      return null;
    }
    return bindingKey;
  }

  if (isPlainObject(entry)) {
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_COMPOSE_PORT_OBJECT_KEYS.has(key)) {
        problems.push(`services.caddy.ports[${index}] contains unapproved key ${JSON.stringify(key)}.`);
      }
    }
    if (entry.mode !== undefined && entry.mode !== "ingress") {
      problems.push(
        `services.caddy.ports[${index}].mode must be "ingress"; found ${JSON.stringify(entry.mode)}.`,
      );
    }
    const target = entry.target;
    const publishedRaw = entry.published;
    const published =
      typeof publishedRaw === "number"
        ? publishedRaw
        : typeof publishedRaw === "string" && /^\d+$/.test(publishedRaw)
          ? Number(publishedRaw)
          : Number.NaN;
    const protocol =
      entry.protocol === undefined
        ? "tcp"
        : typeof entry.protocol === "string"
          ? entry.protocol.toLowerCase()
          : "";
    const bindingKey = `${target}/${protocol}`;
    if (!Number.isInteger(target) || published !== target || !APPROVED_CADDY_PORT_BINDINGS.has(bindingKey)) {
      problems.push(
        `services.caddy.ports[${index}] (${JSON.stringify(entry)}) is not an approved HTTP/HTTPS port binding (80:80/tcp, 443:443/tcp, 443:443/udp).`,
      );
      return null;
    }
    if (entry.host_ip !== undefined && entry.host_ip !== "") {
      if (typeof entry.host_ip !== "string") {
        problems.push(`services.caddy.ports[${index}].host_ip must be a bind IP string.`);
        return null;
      }
      const validHostIp =
        mode === "rendered"
          ? isValidBindIp(entry.host_ip)
          : isValidBindIp(entry.host_ip) || isApprovedRawPortBindHost(entry.host_ip, target);
      if (!validHostIp) {
        problems.push(
          `services.caddy.ports[${index}].host_ip ${JSON.stringify(entry.host_ip)} is not a valid bind IP address.`,
        );
        return null;
      }
    }
    return bindingKey;
  }

  problems.push(`services.caddy.ports[${index}] must be a port string or object.`);
  return null;
}

function validateCaddyPorts(ports, mode, problems) {
  if (!Array.isArray(ports) || ports.length === 0) {
    problems.push("services.caddy.ports must declare approved HTTP/HTTPS port bindings.");
    return;
  }
  const seen = new Set();
  for (const [index, entry] of ports.entries()) {
    const bindingKey = parseCaddyPortEntry(entry, mode, index, problems);
    if (bindingKey === null) {
      continue;
    }
    if (seen.has(bindingKey)) {
      problems.push(`services.caddy.ports contains duplicate binding ${JSON.stringify(bindingKey)}.`);
    } else {
      seen.add(bindingKey);
    }
  }
}

// The one network compose.email.yaml adds: a plain NAT bridge with a pinned
// Linux interface name, so a host firewall rule can match it by name. Only a
// rendered configuration may carry it; the raw compose.yaml a restore writes
// keeps workerd on the internal network alone.
const EGRESS_BRIDGE_NAME_OPTION = "com.docker.network.bridge.name";
const LINUX_INTERFACE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/;
const ALLOWED_EGRESS_NETWORK_KEYS = new Set(["name", "driver", "driver_opts", "ipam"]);

function validateEgressNetwork(networkDef, problems) {
  if (!isPlainObject(networkDef)) {
    problems.push("networks.egress must be an object.");
    return;
  }
  for (const netKey of Object.keys(networkDef)) {
    if (!ALLOWED_EGRESS_NETWORK_KEYS.has(netKey)) {
      problems.push(`networks.egress.${netKey} is not allowed.`);
    }
  }
  if (networkDef.driver !== "bridge") {
    problems.push(`networks.egress.driver must be "bridge"; found ${JSON.stringify(networkDef.driver)}.`);
  }
  if (networkDef.ipam !== undefined && (!isPlainObject(networkDef.ipam) || Object.keys(networkDef.ipam).length > 0)) {
    problems.push("networks.egress.ipam must be an empty object when present.");
  }
  const options = networkDef.driver_opts;
  const optionKeys = isPlainObject(options) ? Object.keys(options) : [];
  if (
    optionKeys.length !== 1 ||
    optionKeys[0] !== EGRESS_BRIDGE_NAME_OPTION ||
    typeof options[EGRESS_BRIDGE_NAME_OPTION] !== "string" ||
    !LINUX_INTERFACE_NAME_PATTERN.test(options[EGRESS_BRIDGE_NAME_OPTION])
  ) {
    problems.push(
      `networks.egress.driver_opts must set only ${EGRESS_BRIDGE_NAME_OPTION} to an interface name of 15 characters or fewer; found ${JSON.stringify(options)}.`,
    );
  }
}

function extractServiceNetworkNames(networks) {
  if (Array.isArray(networks)) {
    if (!networks.every((entry) => typeof entry === "string" && entry.length > 0)) {
      return null;
    }
    return networks;
  }
  if (isPlainObject(networks)) {
    const keys = Object.keys(networks);
    for (const key of keys) {
      const config = networks[key];
      if (config !== null && !isPlainObject(config)) {
        return null;
      }
    }
    return keys;
  }
  return null;
}

/**
 * Validates a parsed Compose structure (either from `parseComposeYaml` or
 * `docker compose config --format json`) completely in memory. Ensures only
 * the expected hardened `workerd` and `caddy` services exist with no
 * privilege escalation, host namespaces, unapproved capabilities, unapproved
 * host bind mounts, unpinned/mismatched images, Caddy custom builds, or
 * non-internal `workerd` network attachments.
 */
export function validateComposeConfig(compose, options = {}) {
  const problems = [];
  if (!isPlainObject(compose)) {
    return { ok: false, problems: ["Compose configuration must be an object."] };
  }
  const mode = options.mode === "rendered" ? "rendered" : "raw";
  // Whether the env file names compose.email.yaml (validateEnvFileForCompose).
  // In rendered mode the egress network must be present exactly when it does.
  const emailOverride = options.emailOverride === true;
  const checkOptions = {
    mode,
    expectedWorkerdImage: options.expectedWorkerdImage,
    expectedCaddyImage: options.expectedCaddyImage,
    expectedEnvFile: options.expectedEnvFile,
    expectedCaddyfile: options.expectedCaddyfile,
  };

  for (const key of Object.keys(compose)) {
    if (!ALLOWED_COMPOSE_TOP_LEVEL_KEYS.has(key)) {
      problems.push(`Compose top-level key ${JSON.stringify(key)} is not allowed.`);
    }
  }
  if (compose.name === undefined) {
    // Without it Compose names the project after the directory, so a plain
    // `docker compose` and the scripts could act on different projects.
    problems.push("Compose must set name: (the Compose project name).");
  } else if (!isValidComposeProjectName(compose.name)) {
    problems.push(
      `Compose top-level name ${JSON.stringify(compose.name)} must match Docker Compose's safe project-name pattern (${COMPOSE_PROJECT_NAME_PATTERN.source}).`,
    );
  } else if (options.expectedProjectName !== undefined && compose.name !== options.expectedProjectName) {
    problems.push(
      `Compose top-level name ${JSON.stringify(compose.name)} must be the Compose project the scripts act on, ${JSON.stringify(options.expectedProjectName)}; ` +
        "otherwise a later plain docker compose would start a second stack with an empty data volume.",
    );
  }

  const services = compose.services;
  if (!isPlainObject(services)) {
    problems.push("Compose configuration must declare a services object.");
    return { ok: false, problems };
  }
  const serviceNames = Object.keys(services).sort();
  if (
    serviceNames.length !== EXPECTED_COMPOSE_SERVICES.length ||
    serviceNames.some((name, index) => name !== EXPECTED_COMPOSE_SERVICES[index])
  ) {
    problems.push(
      `Compose services must contain exactly ${EXPECTED_COMPOSE_SERVICES.join(" and ")}; found ${serviceNames.join(", ") || "none"}.`,
    );
  }

  const limited = hasContainerLimits(compose);
  const caddyVolumeMounts = limited ? CADDY_VOLUME_MOUNTS : OLDER_CADDY_VOLUME_MOUNTS;
  if (limited) {
    for (const name of EXPECTED_COMPOSE_SERVICES) {
      if (isPlainObject(services[name])) {
        validateContainerLimits(name, services[name], mode, problems);
      }
    }
    if (isPlainObject(services.workerd) && services.workerd.sysctls !== undefined) {
      problems.push("services.workerd must not set sysctls.");
    }
    if (isPlainObject(services.caddy)) {
      validateUnprivilegedCaddy(services.caddy, problems);
    }
  }

  // ---- Validate workerd service ----
  const allowedWorkerdKeys = mode === "rendered" ? ALLOWED_WORKERD_RENDERED_KEYS : ALLOWED_WORKERD_RAW_KEYS;
  if (
    services.workerd !== undefined &&
    validateComposeServiceCommon("workerd", services.workerd, allowedWorkerdKeys, mode, problems)
  ) {
    const workerd = services.workerd;
    if (!isPinnedWorkerdImageRef(workerd.image)) {
      problems.push(`services.workerd.image ${JSON.stringify(workerd.image)} is not a valid pinned image reference.`);
    } else if (
      checkOptions.expectedWorkerdImage !== undefined &&
      workerd.image !== checkOptions.expectedWorkerdImage
    ) {
      problems.push(
        `services.workerd.image ${JSON.stringify(workerd.image)} does not match expected image ${JSON.stringify(checkOptions.expectedWorkerdImage)}.`,
      );
    }
    if (workerd.user !== "65532:65532") {
      problems.push(`services.workerd.user must be "65532:65532"; found ${JSON.stringify(workerd.user)}.`);
    }
    if (workerd.expose !== undefined) {
      if (
        !Array.isArray(workerd.expose) ||
        workerd.expose.some((port) => String(port) !== "8787")
      ) {
        problems.push(
          `services.workerd.expose may expose only internal port 8787; found ${JSON.stringify(workerd.expose)}.`,
        );
      }
    }
    const workerdNetworks = extractServiceNetworkNames(workerd.networks);
    const workerdNetworkSet = workerdNetworks === null ? "" : [...workerdNetworks].sort().join(",");
    if (mode === "rendered" && emailOverride) {
      if (workerdNetworkSet !== "backend,egress") {
        problems.push(
          `services.workerd.networks must be ["backend", "egress"], because the env file turns on compose.email.yaml; found ${JSON.stringify(workerd.networks)}.`,
        );
      }
    } else if (workerdNetworkSet !== "backend") {
      problems.push(
        mode === "rendered"
          ? `services.workerd.networks must be ["backend"], because the env file does not turn on compose.email.yaml; found ${JSON.stringify(workerd.networks)}.`
          : `services.workerd.networks must explicitly restrict workerd to only ["backend"]; found ${JSON.stringify(workerd.networks)}.`,
      );
    }
    if (workerd.build !== undefined) {
      if (!isPlainObject(workerd.build)) {
        problems.push("services.workerd.build must be an object when present.");
      } else {
        for (const buildKey of Object.keys(workerd.build)) {
          if (!ALLOWED_WORKERD_BUILD_KEYS.has(buildKey)) {
            problems.push(`services.workerd.build contains unapproved key ${JSON.stringify(buildKey)}.`);
          }
        }
        const ctx = workerd.build.context;
        if (
          mode === "raw"
            ? ctx !== "." && ctx !== "./"
            : typeof ctx !== "string" || !isSafeAbsoluteConfigPath(ctx)
        ) {
          problems.push(`services.workerd.build.context ${JSON.stringify(ctx)} is not allowed.`);
        }
        if (workerd.build.dockerfile !== "docker/production.Dockerfile") {
          problems.push(
            `services.workerd.build.dockerfile ${JSON.stringify(workerd.build.dockerfile)} is not allowed.`,
          );
        }
      }
    }

    if (!Array.isArray(workerd.volumes)) {
      problems.push("services.workerd.volumes must be an array.");
    } else {
      let hasDataVolume = false;
      let hasEnvBind = false;
      for (const [index, rawVol] of workerd.volumes.entries()) {
        const vol = normalizeComposeVolumeEntry(rawVol, "workerd", index, problems);
        if (vol === null) {
          continue;
        }
        if (vol.target === "/data") {
          if (isOwnNamedVolume("workerd", vol, WORKERD_VOLUME_MOUNTS, problems)) {
            hasDataVolume = true;
          }
        } else if (vol.target === "/etc/confab/production.env") {
          if (vol.type !== "bind" || !vol.readOnly || !isApprovedEnvSource(vol.source, checkOptions)) {
            problems.push(
              `services.workerd /etc/confab/production.env mount must be a read-only bind from the approved env file (found ${JSON.stringify(vol)}).`,
            );
          } else {
            hasEnvBind = true;
          }
        } else {
          problems.push(
            `services.workerd has unapproved volume mount target ${JSON.stringify(vol.target)} (source ${JSON.stringify(vol.source)}).`,
          );
        }
      }
      if (!hasDataVolume) {
        problems.push("services.workerd must mount a named Docker volume at /data.");
      }
      if (!hasEnvBind) {
        problems.push("services.workerd must mount the approved production env file read-only at /etc/confab/production.env.");
      }
    }
  }

  // ---- Validate caddy service ----
  const allowedCaddyKeys = mode === "rendered" ? ALLOWED_CADDY_RENDERED_KEYS : ALLOWED_CADDY_RAW_KEYS;
  if (
    services.caddy !== undefined &&
    validateComposeServiceCommon("caddy", services.caddy, allowedCaddyKeys, mode, problems)
  ) {
    const caddy = services.caddy;
    if (!isPinnedCaddyImageRef(caddy.image)) {
      problems.push(`services.caddy.image ${JSON.stringify(caddy.image)} is not a valid pinned Caddy image reference.`);
    } else if (
      checkOptions.expectedCaddyImage !== undefined &&
      checkOptions.expectedCaddyImage !== null &&
      caddy.image !== checkOptions.expectedCaddyImage
    ) {
      problems.push(
        `services.caddy.image ${JSON.stringify(caddy.image)} does not match expected image ${JSON.stringify(checkOptions.expectedCaddyImage)}.`,
      );
    }
    if (caddy.cap_add !== undefined) {
      if (!Array.isArray(caddy.cap_add)) {
        problems.push("services.caddy.cap_add must be an array.");
      } else {
        for (const cap of caddy.cap_add) {
          const normalized = typeof cap === "string" ? cap.replace(/^CAP_/i, "").toUpperCase() : "";
          if (normalized !== "NET_BIND_SERVICE") {
            problems.push(`services.caddy.cap_add contains unapproved capability ${JSON.stringify(cap)}.`);
          }
        }
      }
    }
    validateCaddyDependsOn(caddy.depends_on, problems);
    validateComposeEnvFile("caddy", caddy.env_file, checkOptions, problems);
    if (mode === "rendered") {
      validateRenderedCaddyEnvironment(caddy.environment, problems);
    } else {
      validateRawCaddyEnvironment(caddy.environment, problems);
    }
    validateCaddyPorts(caddy.ports, mode, problems);
    const caddyNetworks = extractServiceNetworkNames(caddy.networks);
    const sortedCaddyNetworks = caddyNetworks === null ? null : [...caddyNetworks].sort();
    if (
      sortedCaddyNetworks === null ||
      sortedCaddyNetworks.length !== 2 ||
      sortedCaddyNetworks[0] !== "backend" ||
      sortedCaddyNetworks[1] !== "edge"
    ) {
      problems.push(
        `services.caddy.networks must attach caddy exclusively to ["backend", "edge"]; found ${JSON.stringify(caddy.networks)}.`,
      );
    }

    if (!Array.isArray(caddy.volumes)) {
      problems.push("services.caddy.volumes must be an array.");
    } else {
      let hasCaddyfile = false;
      for (const [index, rawVol] of caddy.volumes.entries()) {
        const vol = normalizeComposeVolumeEntry(rawVol, "caddy", index, problems);
        if (vol === null) {
          continue;
        }
        if (vol.target === "/etc/caddy/Caddyfile") {
          if (vol.type !== "bind" || !vol.readOnly || !isApprovedCaddyfileSource(vol.source, checkOptions)) {
            problems.push(
              `services.caddy /etc/caddy/Caddyfile mount must be a read-only bind from the repository Caddyfile (found ${JSON.stringify(vol)}).`,
            );
          } else {
            hasCaddyfile = true;
          }
        } else if (caddyVolumeMounts.has(vol.target)) {
          isOwnNamedVolume("caddy", vol, caddyVolumeMounts, problems);
        } else {
          problems.push(
            `services.caddy has unapproved volume mount target ${JSON.stringify(vol.target)} (source ${JSON.stringify(vol.source)}).`,
          );
        }
      }
      if (!hasCaddyfile) {
        problems.push("services.caddy must mount the repository Caddyfile read-only at /etc/caddy/Caddyfile.");
      }
    }
  }

  // ---- Validate networks ----
  if (!isPlainObject(compose.networks)) {
    problems.push("Compose networks must declare the edge and internal backend networks.");
  } else {
    for (const [networkName, networkDef] of Object.entries(compose.networks)) {
      checkResourceName("networks", networkName, networkDef, compose.name, problems);
      if (networkName === "egress" && mode === "rendered" && emailOverride) {
        validateEgressNetwork(networkDef, problems);
        continue;
      }
      if (!ALLOWED_COMPOSE_NETWORK_NAMES.has(networkName)) {
        problems.push(`networks.${networkName} is not in the allowed Compose networks set (backend, edge).`);
        continue;
      }
      if (networkDef === null) {
        continue;
      }
      if (!isPlainObject(networkDef)) {
        problems.push(`networks.${networkName} must be an object or null.`);
        continue;
      }
      for (const netKey of Object.keys(networkDef)) {
        if (!ALLOWED_COMPOSE_NETWORK_KEYS.has(netKey)) {
          problems.push(`networks.${networkName}.${netKey} is not allowed.`);
        }
      }
      if (networkDef.driver !== undefined && networkDef.driver !== "bridge") {
        problems.push(
          `networks.${networkName}.driver must be "bridge"; found ${JSON.stringify(networkDef.driver)}.`,
        );
      }
      if (
        networkDef.ipam !== undefined &&
        (!isPlainObject(networkDef.ipam) || Object.keys(networkDef.ipam).length > 0)
      ) {
        problems.push(`networks.${networkName}.ipam must be an empty object when present.`);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(compose.networks, "edge")) {
      problems.push("networks.edge must be declared.");
    }
    if (!isPlainObject(compose.networks.backend) || compose.networks.backend.internal !== true) {
      problems.push("networks.backend must be declared with internal: true.");
    }
    if (mode === "rendered" && emailOverride && !Object.hasOwn(compose.networks, "egress")) {
      problems.push("networks.egress must be declared, because the env file turns on compose.email.yaml.");
    }
  }

  // ---- Validate top-level volumes ----
  if (compose.volumes !== undefined) {
    if (!isPlainObject(compose.volumes)) {
      problems.push("Compose volumes must be an object when present.");
    } else {
      for (const [volName, volDef] of Object.entries(compose.volumes)) {
        if (![...WORKERD_VOLUME_MOUNTS.values(), ...caddyVolumeMounts.values()].includes(volName)) {
          problems.push(`volumes.${volName} is not in the allowed Compose volumes set.`);
          continue;
        }
        if (volDef === null) {
          continue;
        }
        if (!isPlainObject(volDef)) {
          problems.push(`volumes.${volName} must be an object or null.`);
          continue;
        }
        for (const volKey of Object.keys(volDef)) {
          if (volKey !== "name") {
            problems.push(`volumes.${volName}.${volKey} is not allowed (no custom volume driver or driver_opts).`);
          }
        }
        checkResourceName("volumes", volName, volDef, compose.name, problems);
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

/**
 * Parses and validates raw `compose.yaml` text completely in memory before any
 * file is written to disk.
 */
export function validateComposeYaml(yamlText, options = {}) {
  let parsed;
  try {
    parsed = parseComposeYaml(yamlText);
  } catch (error) {
    return {
      ok: false,
      parsed: null,
      problems: [`Compose YAML parse error: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const result = validateComposeConfig(parsed, { ...options, mode: "raw" });
  return {
    ok: result.ok,
    parsed: result.ok ? parsed : null,
    problems: result.problems,
  };
}

/**
 * The in-memory checks a restore makes of a snapshot's compose.yaml, env file
 * and rendered configuration, as the backup can run them when it takes the
 * snapshot. Returns the problems, each prefixed with the part it concerns;
 * none quotes the env file.
 */
export function validateSnapshotForRestore({ composeYaml, envText, envFile, rendered, workerdImage, caddyImage, projectName }) {
  const envCheck = validateEnvFileForCompose(envText, { envFile });
  const rawCheck = validateComposeYaml(composeYaml, {
    expectedWorkerdImage: workerdImage,
    expectedCaddyImage: caddyImage,
    expectedProjectName: projectName,
  });
  const renderedCheck = validateComposeConfig(rendered, {
    mode: "rendered",
    expectedWorkerdImage: workerdImage,
    expectedCaddyImage: caddyImage,
    expectedEnvFile: envFile,
    emailOverride: envCheck.emailOverride,
  });
  return [
    ...rawCheck.problems.map((problem) => `compose.yaml: ${problem}`),
    ...envCheck.problems.map((problem) => `env file: ${problem}`),
    ...renderedCheck.problems.map((problem) => `rendered configuration: ${problem}`),
  ];
}

// ---------------------------------------------------------------------------
// What an env file may tell Compose
// ---------------------------------------------------------------------------

// The two file lists the restore validator knows, and whether each turns on
// compose.email.yaml.
const COMPOSE_FILE_LISTS = new Map([
  ["compose.yaml", false],
  ["compose.yaml:compose.email.yaml", true],
]);
const COMPOSE_FILE_LINE = /^(?:export[ \t]+)?COMPOSE_FILE=(["']?)([A-Za-z0-9._:-]+)\1[ \t]*$/;
const COMPOSE_FILE_COMMENT_LINE = /^[ \t]*#[ \t]*COMPOSE_FILE=compose\.yaml(?::compose\.email\.yaml)?[ \t]*$/;
const CONFAB_ENV_FILE_LINE = /^(?:export[ \t]+)?CONFAB_ENV_FILE=(["']?)(\/[A-Za-z0-9._\/-]+)\1[ \t]*$/;

/**
 * Checks what an env file can make Compose do besides interpolate values.
 * Compose reads COMPOSE_FILE, COMPOSE_PATH_SEPARATOR, COMPOSE_PROJECT_NAME,
 * COMPOSE_PROFILES, COMPOSE_ENV_FILES and the like from the env file, and
 * compose.yaml mounts ${CONFAB_ENV_FILE} into workerd, so either can change
 * what runs.
 *
 * Compose's env-file grammar accepts `KEY: value`, leading whitespace,
 * `export`, a second assignment after a closing quote, and quoted values that
 * run across lines, so this does not parse it. It treats every line that
 * contains `COMPOSE_` or `CONFAB_ENV_FILE` (any case) as a setting, and allows
 * only one plain `COMPOSE_FILE=` line naming one of the two lists, its
 * commented-out form, and `CONFAB_ENV_FILE=` naming `envFile` itself. Lines
 * are split on LF only, so a CR or Unicode separator cannot hide a second
 * setting from this check. The restore still renders with Compose afterwards,
 * which is the check of what actually runs; this one fails closed earlier,
 * before any file is written.
 *
 * Problems name line numbers, never line text, which may hold a secret.
 */
export function validateEnvFileForCompose(envText, { envFile }) {
  const problems = [];
  let fileList = null;
  const fileListLines = [];
  envText.split("\n").forEach((rawLine, index) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const lineNo = index + 1;
    if (/compose_/i.test(line)) {
      const match = COMPOSE_FILE_LINE.exec(line);
      if (match !== null && COMPOSE_FILE_LISTS.has(match[2])) {
        fileList = match[2];
        fileListLines.push(lineNo);
      } else if (!COMPOSE_FILE_COMMENT_LINE.test(line)) {
        problems.push(
          `line ${lineNo} mentions COMPOSE_ in a form the scripts do not accept. The only Compose setting allowed in the env file is ` +
            `a line of its own reading COMPOSE_FILE=compose.yaml or COMPOSE_FILE=compose.yaml:compose.email.yaml.`,
        );
      }
    }
    if (/confab_env_file/i.test(line)) {
      const match = CONFAB_ENV_FILE_LINE.exec(line);
      if (match === null || match[2] !== envFile) {
        problems.push(
          `line ${lineNo} mentions CONFAB_ENV_FILE. compose.yaml mounts that path into workerd, so the env file may set it only to its own path (${envFile}); ` +
            `set it in the shell instead.`,
        );
      }
    }
  });
  if (fileListLines.length > 1) {
    problems.push(`COMPOSE_FILE is set on line ${fileListLines.join(" and line ")}; set it once.`);
  }
  return {
    ok: problems.length === 0,
    problems,
    emailOverride: fileList !== null && COMPOSE_FILE_LISTS.get(fileList) === true,
  };
}
