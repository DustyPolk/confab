import type { RunningApp } from "./app";
import type { HttpClient } from "./http";

/** The first-run setup URL and one-time token read from startup logs. */
export interface SetupInfo {
  setupUrl: string;
  setupToken: string;
  /** The complete JSON log line the values were read from. */
  logLine: string;
}

const SETUP_LOG_MARKER = "first-run setup required";
const SETUP_TOKEN_PATTERN = /^setup_[A-Za-z0-9_-]{43}$/;
/** As long as the app gets to start: the line follows the migrations, which are slow on a busy disk. */
const SETUP_INFO_TIMEOUT_MS = 15_000;

interface SetupLogPayload {
  setupUrl?: unknown;
  setupToken?: unknown;
}

function parseSetupLogLine(line: string): { setupUrl: string; setupToken: string } {
  let payload: SetupLogPayload | undefined;
  try {
    payload = JSON.parse(line) as SetupLogPayload;
  } catch {
    const start = line.indexOf("{");
    const end = line.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        payload = JSON.parse(line.slice(start, end + 1)) as SetupLogPayload;
      } catch {
        payload = undefined;
      }
    }
  }

  if (payload === undefined || payload === null || typeof payload !== "object") {
    throw new Error(`The setup log line is not JSON: ${line}`);
  }
  if (typeof payload.setupUrl !== "string" || typeof payload.setupToken !== "string") {
    throw new Error(`The setup log line is missing setupUrl or setupToken: ${line}`);
  }
  if (!SETUP_TOKEN_PATTERN.test(payload.setupToken)) {
    throw new Error(`The setup token in the startup log has an unexpected format: ${line}`);
  }
  return { setupUrl: payload.setupUrl, setupToken: payload.setupToken };
}

/**
 * Waits for the first-run setup log line on stdout and returns the setup URL
 * and one-time setup token. This mirrors how an operator reads the startup
 * logs to complete first-run setup; there is no test bypass.
 */
export async function waitForSetupInfo(
  app: RunningApp,
  options: { timeoutMs?: number } = {},
): Promise<SetupInfo> {
  const line = await app.logs.stdout.waitFor(SETUP_LOG_MARKER, {
    timeoutMs: options.timeoutMs ?? SETUP_INFO_TIMEOUT_MS,
    description: "the first-run setup log line on stdout",
  });
  const { setupUrl, setupToken } = parseSetupLogLine(line);
  return { setupUrl, setupToken, logLine: line };
}

/** Input for completing first-run setup through the HTTP API. */
export interface SetupInput {
  setupToken: string;
  workspaceName: string;
  email: string;
  handle: string;
  displayName: string;
  password: string;
}

export interface CompletedSetup {
  info: SetupInfo;
  input: SetupInput;
  response: Awaited<ReturnType<HttpClient["post"]>>;
  client: HttpClient;
}

/**
 * Drives first-run setup against a fresh app exactly like an operator would:
 * reads the token from startup logs, then posts the setup form with the
 * client's default same-origin Origin header and cookie jar.
 */
export async function completeFirstRunSetup(
  app: RunningApp,
  input?: Partial<SetupInput>,
  options: { timeoutMs?: number } = {},
): Promise<CompletedSetup> {
  const info = await waitForSetupInfo(app, options);
  const client = app.client();
  const setupInput: SetupInput = {
    setupToken: info.setupToken,
    workspaceName: "Test Workspace",
    email: "admin@example.test",
    handle: "admin",
    displayName: "Admin User",
    password: "correct-horse-battery",
    ...input,
  };
  const response = await client.post("/api/setup", { json: setupInput });
  return { info, input: setupInput, response, client };
}
