// Strict in-memory Docker Compose YAML parser and structural validator.
//
// This module has no filesystem, process, or Docker dependencies so backup
// restores can verify Compose files completely in memory before touching disk,
// and unit tests can exercise every rejection rule directly.

const ALLOWED_COMPOSE_TOP_LEVEL_KEYS = new Set(["name", "services", "networks", "volumes"]);
const EXPECTED_COMPOSE_SERVICES = Object.freeze(["caddy", "workerd"]);
const FORBIDDEN_COMPOSE_SERVICE_KEYS = Object.freeze([
  "network_mode",
  "pid",
  "ipc",
  "uts",
  "cgroup",
  "userns_mode",
  "devices",
  "device_cgroup_rules",
  "sysctls",
  "runtime",
  "extends",
  "volumes_from",
  "command",
  "entrypoint",
  "post_start",
  "pre_stop",
]);
const PINNED_CADDY_IMAGE_PATTERN =
  /^caddy:[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-f]{64})?$/;
const PINNED_IMAGE_TAG_OR_DIGEST_PATTERN =
  /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})(?:@sha256:[0-9a-f]{64})?$/;
const APPROVED_RAW_ENV_SOURCES = new Set([
  "${TEAM_CHAT_ENV_FILE:-./env/production.env}",
  "${TEAM_CHAT_ENV_FILE}",
  "./env/production.env",
  "env/production.env",
]);
const APPROVED_RAW_CADDYFILE_SOURCES = new Set(["./docker/Caddyfile", "docker/Caddyfile"]);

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

function validateComposeServiceCommon(serviceName, service, problems) {
  if (!isPlainObject(service)) {
    problems.push(`services.${serviceName} must be an object.`);
    return false;
  }
  if (service.privileged !== undefined && service.privileged !== false) {
    problems.push(`services.${serviceName} must not set privileged mode.`);
  }
  for (const key of FORBIDDEN_COMPOSE_SERVICE_KEYS) {
    const val = service[key];
    if (val !== undefined && !(Array.isArray(val) && val.length === 0)) {
      problems.push(`services.${serviceName} must not set ${key}.`);
    }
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
  if (service.security_opt !== undefined) {
    if (!Array.isArray(service.security_opt)) {
      problems.push(`services.${serviceName}.security_opt must be an array.`);
    } else {
      for (const opt of service.security_opt) {
        if (
          typeof opt !== "string" ||
          (opt !== "no-new-privileges:true" && opt !== "no-new-privileges")
        ) {
          problems.push(
            `services.${serviceName}.security_opt contains unapproved option ${JSON.stringify(opt)}.`,
          );
        }
      }
    }
  }
  return true;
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

  // ---- Validate workerd service ----
  if (services.workerd !== undefined && validateComposeServiceCommon("workerd", services.workerd, problems)) {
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
    if (workerd.cap_add !== undefined && (!Array.isArray(workerd.cap_add) || workerd.cap_add.length > 0)) {
      problems.push("services.workerd must not add any Linux capabilities (cap_add).");
    }
    if (workerd.ports !== undefined && (!Array.isArray(workerd.ports) || workerd.ports.length > 0)) {
      problems.push("services.workerd must not publish host ports.");
    }
    const workerdNetworks = extractServiceNetworkNames(workerd.networks);
    if (workerdNetworks === null || workerdNetworks.length !== 1 || workerdNetworks[0] !== "backend") {
      problems.push(
        `services.workerd.networks must explicitly restrict workerd to only ["backend"]; found ${JSON.stringify(workerd.networks)}.`,
      );
    }
    if (workerd.build !== undefined) {
      if (!isPlainObject(workerd.build)) {
        problems.push("services.workerd.build must be an object when present.");
      } else {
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
    validateComposeEnvFile("workerd", workerd.env_file, checkOptions, problems);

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
          if (vol.type !== "volume" || vol.source.includes("/") || vol.source.includes("..")) {
            problems.push("services.workerd /data mount must be a named Docker volume, not a host bind mount.");
          } else {
            hasDataVolume = true;
          }
        } else if (vol.target === "/etc/team-chat/production.env") {
          if (vol.type !== "bind" || !vol.readOnly || !isApprovedEnvSource(vol.source, checkOptions)) {
            problems.push(
              `services.workerd /etc/team-chat/production.env mount must be a read-only bind from the approved env file (found ${JSON.stringify(vol)}).`,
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
        problems.push("services.workerd must mount the approved production env file read-only at /etc/team-chat/production.env.");
      }
    }
  }

  // ---- Validate caddy service ----
  if (services.caddy !== undefined && validateComposeServiceCommon("caddy", services.caddy, problems)) {
    const caddy = services.caddy;
    if (caddy.build !== undefined) {
      problems.push("services.caddy must not declare build (use the pinned Caddy image directly).");
    }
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
    validateComposeEnvFile("caddy", caddy.env_file, checkOptions, problems);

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
        } else if (vol.target === "/data" || vol.target === "/config") {
          if (vol.type !== "volume" || vol.source.includes("/") || vol.source.includes("..")) {
            problems.push(`services.caddy ${vol.target} mount must be a named Docker volume, not a host bind mount.`);
          }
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
    problems.push("Compose networks must declare the internal backend network.");
  } else {
    for (const [networkName, networkDef] of Object.entries(compose.networks)) {
      if (networkDef !== null && !isPlainObject(networkDef)) {
        problems.push(`networks.${networkName} must be an object or null.`);
        continue;
      }
      if (networkDef?.driver === "host") {
        problems.push(`networks.${networkName} must not use the host network driver.`);
      }
    }
    if (!isPlainObject(compose.networks.backend) || compose.networks.backend.internal !== true) {
      problems.push("networks.backend must be declared with internal: true.");
    }
  }

  // ---- Validate top-level volumes ----
  if (compose.volumes !== undefined) {
    if (!isPlainObject(compose.volumes)) {
      problems.push("Compose volumes must be an object when present.");
    } else {
      const allowedTopVolumes = new Set(["data", "caddy-data", "caddy-config"]);
      for (const [volName, volDef] of Object.entries(compose.volumes)) {
        if (!allowedTopVolumes.has(volName)) {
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
