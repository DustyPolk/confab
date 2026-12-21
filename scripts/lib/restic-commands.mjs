// restic commands for backup destinations: argument lists with the reader
// for each command's --json output, the docker run line, and the mapping from
// a failed run to a FailureCode. Pure: no file, process, or Docker access. The
// shell that runs them is scripts/lib/restic.mjs.
//
// Output from restic and from a remote repository is untrusted. Readers keep
// only the closed fields below; failure text is matched against fixed
// patterns to choose a FailureCode and is never printed.
import { COMPOSE_PROJECT_NAME_PATTERN, hasRefusedCharacters } from "./backup.mjs";
import { CREDENTIAL_KEYS, isMountablePath } from "./destination-config.mjs";

const SNAPSHOT_MOUNT = "/snapshot";
const REPOSITORY_MOUNT = "/repo";
const PASSWORD_MOUNT = "/run/secrets/restic-password";
const CACHE_MOUNT = "/cache";
const GOOGLE_CREDENTIALS_MOUNT = "/run/secrets/google-credentials.json";
const RESTORE_MOUNT = "/restore";

/** The most a restore reads of a snapshot's manifest.json: a real one is tens of kilobytes. */
export const MANIFEST_DUMP_LIMIT_BYTES = 1024 * 1024;
/** `restic snapshots --json` is one line; a repository with this many bytes of snapshots is refused. */
const SNAPSHOT_LIST_LIMIT_BYTES = 16 * 1024 * 1024;
/** The most entries a listing keeps when a command does not say. */
const DEFAULT_LISTING_ENTRIES = 5_000_000;

/** restic's documented exit codes that the code branches on (restic 0.17.1 and later). */
export const RESTIC_EXIT = Object.freeze({ ok: 0, repositoryMissing: 10, locked: 11, wrongPassword: 12 });

/** The restic host of every snapshot one install makes: its Compose project name, not the machine's. */
export function resticHost(projectName) {
  if (!COMPOSE_PROJECT_NAME_PATTERN.test(projectName)) {
    throw new Error("Invalid Compose project name.");
  }
  return `confab-${projectName}`;
}

/** restic's `--time` value for a manifest `createdAt`, in UTC (the container runs with TZ=UTC). */
export function resticTime(createdAt) {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid snapshot creation time.");
  }
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/** The arguments every command starts with: repository, password file, cache, --json, and the options. */
export function resticGlobalArgs(destination) {
  const repository = destination.repository.kind === "local" ? REPOSITORY_MOUNT : destination.repository.value;
  const args = ["--repo", repository, "--password-file", PASSWORD_MOUNT, "--cache-dir", CACHE_MOUNT, "--json"];
  for (const { key, value } of destination.options) {
    args.push("-o", `${key}=${value}`);
  }
  return args;
}

/**
 * The global arguments for a command that only reads: `--no-lock` makes restic
 * take no repository lock (restic 0.20 honours it for cat, snapshots, ls, dump
 * and restore). A listing or a restore drill then never holds up a prune, and
 * reads a repository whose locks directory it cannot write.
 */
function readOnlyArgs(destination) {
  return [...resticGlobalArgs(destination), "--no-lock"];
}

// ---------------------------------------------------------------------------
// Output readers. Each takes stdout one line at a time and returns its value,
// or null when the output does not hold what the command must report. A
// reader with `errorLine` is also given stderr, one line at a time.
// ---------------------------------------------------------------------------

function jsonLine(text) {
  if (text.trim() === "") {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const RESTIC_ID_PATTERN = /^[0-9a-f]{8,64}$/;

/** Reads nothing; the exit code alone says whether the command worked. */
function exitCodeReader() {
  return { line() {}, value: () => true };
}

/** What restic says when it cannot give a restored file its recorded owner: root without CAP_CHOWN. */
const OWNERSHIP_ERROR_PATTERN = /^lchown (\/restore\/.+): operation not permitted$/s;

/** One of those errors, naming a path a manifest could hold: one line, no character a manifest string may not hold. */
function isOwnershipError(text) {
  const match = OWNERSHIP_ERROR_PATTERN.exec(text);
  return match !== null && !hasRefusedCharacters(match[1]);
}

/**
 * `restore --json`: the summary on stdout, and on stderr each error and the
 * final count. Run as root with every capability dropped, restic cannot chown
 * a restored file to its recorded owner. It reports each one as an error and
 * exits 1 ("There were N errors"), where a non-root run ignores them. The
 * staged copy's owner does not matter (the drill only reads it; a restore
 * sets /data's owner itself), so a run whose only errors are those is a
 * download. Any other error, or a line that is not restic's JSON, is not.
 */
function restoreReader() {
  let summary = false;
  let ownershipErrors = 0;
  let otherErrors = 0;
  let reported = null;
  return {
    line(text) {
      if (jsonLine(text)?.message_type === "summary") {
        summary = true;
      }
    },
    errorLine(text) {
      const message = jsonLine(text);
      if (message === undefined) {
        otherErrors += text.trim() === "" ? 0 : 1;
      } else if (message?.message_type === "error" && message.during === "restore" && isOwnershipError(String(message.error?.message))) {
        ownershipErrors += 1;
      } else if (message?.message_type === "exit_error") {
        const count = /^Fatal: There were (\d+) errors$/.exec(String(message.message));
        reported = count === null ? -1 : Number(count[1]);
      } else {
        otherErrors += 1;
      }
    },
    value: () => (summary ? { ownershipErrors, otherErrors, reported } : null),
  };
}

/** Exit 1 from a restore whose only errors were the ownership errors it counted (see restoreReader). */
function onlyOwnershipErrors(result, value) {
  return result.exitCode === 1 && value !== null && value.otherErrors === 0 && value.ownershipErrors > 0 && value.reported === value.ownershipErrors;
}

/** `backup --json`: the summary's snapshot id and the bytes it added to the repository. */
function backupSummaryReader() {
  let summary = null;
  return {
    line(text) {
      const message = jsonLine(text);
      if (message?.message_type === "summary" && typeof message.snapshot_id === "string" && RESTIC_ID_PATTERN.test(message.snapshot_id)) {
        summary = {
          resticSnapshot: message.snapshot_id,
          bytes: Number.isSafeInteger(message.data_added_packed) ? message.data_added_packed : null,
        };
      }
    },
    value: () => summary,
  };
}

/**
 * `ls --json`: the regular files in the snapshot with their sizes, a count of
 * entries that are neither files nor directories (links, devices, sockets),
 * and whether the listing held more files than `maxEntries`.
 */
function listingReader({ maxEntries }) {
  return () => {
    const files = [];
    let special = 0;
    let truncated = false;
    let sawListing = false;
    return {
      line(text) {
        const message = jsonLine(text);
        if (message?.struct_type !== "node" || typeof message.type !== "string") {
          return;
        }
        if (message.type === "file" && typeof message.path === "string" && Number.isSafeInteger(message.size)) {
          sawListing = true;
          if (files.length < maxEntries) {
            files.push({ path: message.path, size: message.size });
          } else {
            truncated = true;
          }
        } else if (message.type !== "dir" && message.type !== "file") {
          sawListing = true;
          special += 1;
        }
      },
      value: () => (sawListing ? { files, special, truncated } : null),
    };
  };
}

const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * `snapshots --json`: each snapshot's restic id (null unless it is hex), time
 * (null unless an ISO UTC timestamp), tags, and host. Everything else in the
 * entry is dropped.
 */
function snapshotListReader() {
  let snapshots = null;
  return {
    line(text) {
      const message = jsonLine(text);
      if (Array.isArray(message)) {
        snapshots = message.map((entry) => ({
          id: typeof entry?.id === "string" && RESTIC_ID_PATTERN.test(entry.id) ? entry.id : null,
          time: typeof entry?.time === "string" && ISO_TIME_PATTERN.test(entry.time) && !Number.isNaN(Date.parse(entry.time)) ? entry.time : null,
          tags: Array.isArray(entry?.tags) ? entry.tags.filter((tag) => typeof tag === "string") : [],
          hostname: typeof entry?.hostname === "string" ? entry.hostname : null,
        }));
      }
    },
    value: () => snapshots,
  };
}

/**
 * `dump`: the file's text, up to `limit` bytes. Once the text is over the
 * limit the reader asks the runner to stop (a `false` return), keeps nothing
 * more, and reports no value.
 */
function boundedTextReader(limit) {
  return () => {
    const lines = [];
    let size = 0;
    let overflow = false;
    return {
      line(text) {
        if (overflow) {
          return false;
        }
        size += Buffer.byteLength(text) + 1;
        if (size > limit) {
          overflow = true;
          lines.length = 0;
          return false;
        }
        lines.push(text);
        return true;
      },
      value: () => (overflow || lines.length === 0 ? null : lines.join("\n")),
    };
  };
}

// ---------------------------------------------------------------------------
// Commands. `stage` chooses the failure code when nothing more specific is
// known; `reader` makes a fresh output reader for one run.
// ---------------------------------------------------------------------------

const SNAPSHOT_TAG_PATTERN = /^(?:nightly-\d{4}-\d{2}-\d{2})$/;
/** An id a restore may ask for: the grammar only; parseSnapshotId says whether the date is real. */
const REQUESTED_ID_PATTERN = /^(?:nightly-\d{4}-\d{2}-\d{2}|weekly-\d{4}-W\d{2})$/;
const MODE_PATTERN = /^(?:quiesced|online)$/;

export const resticCommands = Object.freeze({
  init: (destination) => ({ stage: "setup", args: [...resticGlobalArgs(destination), "init"], reader: exitCodeReader }),
  /** Cheap read of the repository config: proves reach, credentials, and password. */
  probe: (destination) => ({ stage: "probe", args: [...readOnlyArgs(destination), "cat", "config"], reader: exitCodeReader }),
  backup(destination, { projectName, snapshotId, schemaVersion, mode, createdAt }) {
    if (!SNAPSHOT_TAG_PATTERN.test(snapshotId) || !MODE_PATTERN.test(mode) || !Number.isInteger(schemaVersion)) {
      throw new Error("Invalid snapshot identity for a restic backup.");
    }
    return {
      stage: "backup",
      args: [
        ...resticGlobalArgs(destination),
        "backup",
        "--host",
        resticHost(projectName),
        "--time",
        resticTime(createdAt),
        "--tag",
        "confab",
        "--tag",
        `confab-id:${snapshotId}`,
        "--tag",
        `confab-schema:${schemaVersion}`,
        "--tag",
        `confab-mode:${mode}`,
        SNAPSHOT_MOUNT,
      ],
      reader: backupSummaryReader,
    };
  },
  snapshots: (destination) => ({ stage: "setup", args: [...resticGlobalArgs(destination), "snapshots"], reader: snapshotListReader }),
  list(destination, { resticSnapshot, maxEntries = DEFAULT_LISTING_ENTRIES }) {
    if (!RESTIC_ID_PATTERN.test(resticSnapshot)) {
      throw new Error("Invalid restic snapshot id.");
    }
    return { stage: "verify", args: [...readOnlyArgs(destination), "ls", resticSnapshot], reader: listingReader({ maxEntries }) };
  },
  /**
   * Every Confab snapshot, or only those tagged `confab-id:<snapshotId>`.
   * One `--tag` with a comma means both tags are required; two `--tag`
   * options would mean either (restic's snapshot filter semantics).
   */
  catalog(destination, { snapshotId = null } = {}) {
    if (snapshotId !== null && !REQUESTED_ID_PATTERN.test(snapshotId)) {
      throw new Error("Invalid snapshot id for a restic snapshot filter.");
    }
    return {
      stage: "fetch",
      args: [...readOnlyArgs(destination), "snapshots", "--tag", snapshotId === null ? "confab" : `confab,confab-id:${snapshotId}`],
      reader: snapshotListReader,
      maxLineBytes: SNAPSHOT_LIST_LIMIT_BYTES,
    };
  },
  /** The snapshot's manifest.json text, at most MANIFEST_DUMP_LIMIT_BYTES, before anything else is read. */
  dumpManifest(destination, { resticSnapshot }) {
    if (!RESTIC_ID_PATTERN.test(resticSnapshot)) {
      throw new Error("Invalid restic snapshot id.");
    }
    return {
      stage: "fetch",
      args: [...readOnlyArgs(destination), "dump", resticSnapshot, `${SNAPSHOT_MOUNT}/manifest.json`],
      reader: boundedTextReader(MANIFEST_DUMP_LIMIT_BYTES),
    };
  },
  /** Downloads the whole snapshot into the directory mounted at /restore, as /restore/snapshot/... */
  restore(destination, { resticSnapshot }) {
    if (!RESTIC_ID_PATTERN.test(resticSnapshot)) {
      throw new Error("Invalid restic snapshot id.");
    }
    return {
      stage: "fetch",
      args: [...readOnlyArgs(destination), "restore", resticSnapshot, "--target", RESTORE_MOUNT],
      reader: restoreReader,
      acceptsExit: onlyOwnershipErrors,
    };
  },
  check: (destination) => ({
    stage: "verify",
    args: [...resticGlobalArgs(destination), "check", `--read-data-subset=${destination.verifyPercent}%`],
    reader: exitCodeReader,
  }),
  forget(destination, { projectName, weekday }) {
    return {
      stage: "retention",
      args: [
        ...resticGlobalArgs(destination),
        "forget",
        "--host",
        resticHost(projectName),
        "--tag",
        "confab",
        "--keep-daily",
        String(destination.keep.daily),
        "--keep-weekly",
        String(destination.keep.weekly),
        "--keep-monthly",
        String(destination.keep.monthly),
        ...(destination.pruneWeekday === weekday ? ["--prune"] : []),
      ],
      reader: exitCodeReader,
    };
  },
});

/**
 * The full `docker run` argument list. Secrets never appear: the password and
 * a Google service-account key are read-only file mounts, and each credential
 * from the credentials file is passed as `-e KEY` with no
 * value, so Docker copies it from the environment of the docker client the
 * shell starts. Remote repositories run on Docker's default bridge, a local
 * path with no network. `name` lets the caller force-remove the container.
 */
export function buildDockerRunArgs(destination, {
  image,
  name,
  uid,
  gid,
  resticArgs,
  cacheDir,
  snapshotDir = null,
  restoreDir = null,
  credentialKeys = [],
}) {
  const mount = (source, target, readonly) => {
    if (!isMountablePath(source)) {
      throw new Error("A restic mount path is not allowed.");
    }
    return ["--mount", `type=bind,source=${source},target=${target}${readonly ? ",readonly" : ""}`];
  };
  const args = [
    "run",
    "--rm",
    "--pull",
    "never",
    "--name",
    name,
    "--user",
    `${uid}:${gid}`,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--network",
    destination.repository.kind === "local" ? "none" : "bridge",
    "-e",
    "TZ=UTC",
    "-e",
    "HOME=/tmp",
    ...mount(destination.passwordFile, PASSWORD_MOUNT, true),
    ...mount(cacheDir, CACHE_MOUNT, false),
  ];
  if (destination.repository.kind === "local") {
    args.push(...mount(destination.repository.path, REPOSITORY_MOUNT, false));
  }
  if (snapshotDir !== null) {
    args.push(...mount(snapshotDir, SNAPSHOT_MOUNT, true));
  }
  if (restoreDir !== null) {
    args.push(...mount(restoreDir, RESTORE_MOUNT, false));
  }
  if (destination.googleCredentialsFile !== null) {
    // A path inside the container, not a secret: the key itself is the read-only mount.
    args.push(...mount(destination.googleCredentialsFile, GOOGLE_CREDENTIALS_MOUNT, true), "-e", `GOOGLE_APPLICATION_CREDENTIALS=${GOOGLE_CREDENTIALS_MOUNT}`);
  }
  for (const key of credentialKeys) {
    if (!CREDENTIAL_KEYS.includes(key)) {
      throw new Error("A credential name is not on the allowlist.");
    }
    args.push("-e", key);
  }
  args.push("--entrypoint", "/usr/bin/restic", image, ...resticArgs);
  return args;
}

// ---------------------------------------------------------------------------
// Failed runs
// ---------------------------------------------------------------------------

const AUTH_PATTERNS = /access key id|accesskeyid|signaturedoesnotmatch|invalidaccesskey|access ?denied|forbidden|unauthori[sz]ed|authentication|authorization|invalid credentials|\b40[13]\b|invalidauthenticationinfo|auth.*fail/i;
const NETWORK_PATTERNS = /dial tcp|connection refused|no such host|i\/o timeout|no route to host|network is unreachable|tls:|x509|context deadline exceeded|connection reset|unexpected eof|server misbehaving|bucket does not exist|nosuchbucket|container.*not.*found|does not exist/i;

/** Reads restic's retry chatter and error text into a coarse hint, or null. Never returns the text. */
export function classifyFailureText(text) {
  if (AUTH_PATTERNS.test(text)) {
    return "auth";
  }
  if (NETWORK_PATTERNS.test(text)) {
    return "network";
  }
  return null;
}

/**
 * Maps one failed restic run to a FailureCode. `result` is what the shell
 * reports (`exitCode`, `stoppedBy`, `failureHint`); `stage` is the command's.
 *
 * Measured with restic 0.20.0: exit 10 repository missing, 11 locked,
 * 12 wrong password; an unreachable host, bad keys, or a missing bucket do not
 * fail but retry for 15 minutes, so the shell cuts them off at a timeout and
 * the hint comes from the retry text. Only the probe has its own short
 * timeout; any other step that times out has used up the destination's budget.
 */
export function failureCodeForRestic(result, stage) {
  if (result.stoppedBy === "signal") {
    return "interrupted";
  }
  if (result.exitCode === RESTIC_EXIT.wrongPassword) {
    return "wrong_password";
  }
  if (result.exitCode === RESTIC_EXIT.locked) {
    return "repository_locked";
  }
  if (result.exitCode === RESTIC_EXIT.repositoryMissing) {
    return "repository_unreachable";
  }
  if (result.failureHint === "auth") {
    return "auth_failed";
  }
  if (result.failureHint === "network") {
    return "repository_unreachable";
  }
  if (result.stoppedBy === "timeout" && stage !== "probe") {
    return "budget_exceeded";
  }
  switch (stage) {
    case "probe":
      return "repository_unreachable";
    case "backup":
      return "upload_failed";
    case "verify":
      return "verify_failed";
    case "retention":
      return "retention_failed";
    case "fetch":
      return "download_failed";
    default:
      return "unknown";
  }
}

/**
 * Compares restic's listing of a snapshot with the files the local snapshot
 * holds. Returns problem counts only; listed names are untrusted and are not
 * repeated.
 *
 * @param expected files as `{ path: "manifest.json" | "data/..." | "config/...", size }`
 * @param listing  `{ files, special, truncated }` from the `ls` reader: files as
 *   `{ path: "/snapshot/...", size }`, the number of links and devices, and
 *   whether more files were listed than the reader kept
 */
export function compareSnapshotListing(expected, listing) {
  const want = new Map(expected.map((file) => [`${SNAPSHOT_MOUNT}/${file.path}`, file.size]));
  const got = new Map();
  let duplicate = 0;
  for (const file of listing.files) {
    if (got.has(file.path)) {
      duplicate += 1;
    }
    got.set(file.path, file.size);
  }
  let missing = 0;
  let sizeMismatch = 0;
  for (const [file, size] of want) {
    if (!got.has(file)) {
      missing += 1;
    } else if (got.get(file) !== size) {
      sizeMismatch += 1;
    }
  }
  const extra = [...got.keys()].filter((file) => !want.has(file)).length;
  const problems = [];
  if (missing > 0) problems.push(`${missing} file(s) missing`);
  if (extra > 0) problems.push(`${extra} unexpected file(s)`);
  if (sizeMismatch > 0) problems.push(`${sizeMismatch} file(s) with a different size`);
  if (duplicate > 0) problems.push(`${duplicate} duplicate path(s)`);
  if (listing.special > 0) problems.push(`${listing.special} entr(ies) that are links or devices`);
  if (listing.truncated) problems.push("more files than the manifest lists");
  return { ok: problems.length === 0, problems };
}

/** Files a committed snapshot holds, from its manifest and the manifest file's own size. */
export function expectedSnapshotFiles(manifest, manifestSize) {
  return [
    { path: "manifest.json", size: manifestSize },
    ...manifest.data.files.map((file) => ({ path: `data/${file.path}`, size: file.size })),
    ...manifest.config.files.map((file) => ({ path: file.storage, size: file.size })),
    { path: manifest.config.renderedCompose.storage, size: manifest.config.renderedCompose.size },
  ];
}
