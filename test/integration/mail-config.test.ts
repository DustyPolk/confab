import { createServer } from "node:net";

import { describe, expect, it } from "vitest";

import { AppStartupError, completeFirstRunSetup, startApp, type RunningApp } from "../harness";

const PASSWORD = "smtp-password-that-must-never-leak";
const USERNAME = "smtp-user-that-must-never-leak";

const MAIL_ENV = {
  SMTP_HOST: "mail.example.test",
  SMTP_PORT: "587",
  SMTP_SECURITY: "starttls",
  SMTP_USERNAME: USERNAME,
  SMTP_PASSWORD: PASSWORD,
  MAIL_FROM: "Confab <noreply@example.test>",
} as const;

interface Observation {
  request: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Keys and value types only, so random IDs and timestamps do not matter. */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.length === 0 ? [] : [shapeOf(value[0])];
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shapeOf(inner)]));
  }
  return typeof value;
}

/** Drives the same requests an operator and an Admin would, and records what came back. */
async function observe(app: RunningApp): Promise<Observation[]> {
  const observations: Observation[] = [];
  const record = (request: string, response: Awaited<ReturnType<ReturnType<RunningApp["client"]>["get"]>>, shape: boolean): void => {
    const headers: Record<string, string> = {};
    for (const [name, value] of response.headers.entries()) {
      if (["date", "set-cookie", "content-length"].includes(name)) {
        continue;
      }
      headers[name] = value.replaceAll(String(app.port), "PORT");
    }
    const text = response.bodyText.replaceAll(String(app.port), "PORT");
    let body: unknown = text;
    if ((response.headers.get("content-type") ?? "").includes("json")) {
      body = shape ? shapeOf(JSON.parse(text)) : JSON.parse(text);
    }
    observations.push({ request, status: response.status, headers, body });
  };

  const anonymous = app.client();
  for (const path of ["/api/health", "/api/setup", "/api/auth/me", "/api/no-such-route", "/", "/login"]) {
    record(`GET ${path}`, await anonymous.get(path), false);
  }

  const { client } = await completeFirstRunSetup(app);
  for (const path of ["/api/workspace", "/api/auth/me", "/api/members", "/api/admin/members", "/api/admin/invites", "/api/channels"]) {
    record(`GET ${path} (admin)`, await client.get(path), true);
  }
  return observations;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address !== null && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

describe("email settings", () => {
  it("change nothing a user can observe in Phase 1, and the credentials never reach logs or responses", async () => {
    const off = await startApp();
    const on = await startApp({ env: MAIL_ENV });
    try {
      const withoutMail = await observe(off);
      const withMail = await observe(on);

      // Since Phase 3 the public setup status reports `emailEnabled`, so the sign-in page can offer
      // "Forgot password?". That boolean is the one observable difference, and only there.
      const setupStatus = (entries: typeof withMail): unknown =>
        entries.find((entry) => entry.request === "GET /api/setup")?.body;
      expect(setupStatus(withoutMail)).toEqual({ setupRequired: true, emailEnabled: false });
      expect(setupStatus(withMail)).toEqual({ setupRequired: true, emailEnabled: true });
      const withoutSetup = (entries: typeof withMail): typeof withMail =>
        entries.filter((entry) => entry.request !== "GET /api/setup");
      expect(withoutSetup(withMail)).toEqual(withoutSetup(withoutMail));
      expect(withoutMail.every((entry) => entry.status !== 500)).toBe(true);

      for (const app of [off, on]) {
        const logs = app.logs.combined.text;
        expect(logs).not.toMatch(/smtp|mail/i);
      }
      const everything = JSON.stringify(withMail) + on.logs.combined.text;
      expect(everything).not.toContain(PASSWORD);
      expect(everything).not.toContain(USERNAME);
    } finally {
      await Promise.all([off.stop(), on.stop()]);
    }
  }, 60_000);

  it.each([
    ["SMTP_HOST without MAIL_FROM", { SMTP_HOST: "mail.example.test", SMTP_PASSWORD: PASSWORD }, ["SMTP_HOST", "MAIL_FROM", "SMTP_PASSWORD"]],
    ["MAIL_FROM without SMTP_HOST", { MAIL_FROM: "noreply@example.test" }, ["MAIL_FROM", "SMTP_HOST"]],
    ["an IP address as the host", { ...MAIL_ENV, SMTP_HOST: "192.0.2.10" }, ["SMTP_HOST", "DNS name"]],
    ["a plaintext security mode", { ...MAIL_ENV, SMTP_SECURITY: "none" }, ["SMTP_SECURITY", "no plaintext mode"]],
  ])("stop the Worker with a clear error for %s, without echoing a value", async (_label, env, expected) => {
    const failure = await startApp({ env, startupTimeoutMs: 3_000 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AppStartupError);
    const text = (failure as AppStartupError).message;
    expect(text).toContain("mail configuration invalid");
    for (const fragment of expected) {
      expect(text).toContain(fragment);
    }
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(USERNAME);
    expect(text).not.toContain("192.0.2.10");
  }, 30_000);

  it("answers every request, health check included, with 503 configuration_error and no details, and logs once", async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${String(port)}`;
    const starting = startApp({
      port,
      env: { ...MAIL_ENV, SMTP_HOST: "192.0.2.10" },
      startupTimeoutMs: 4_000,
    }).then(
      () => null,
      (error: unknown) => error,
    );

    const seen: { path: string; status: number; contentType: string | null; text: string }[] = [];
    const deadline = Date.now() + 3_500;
    while (seen.length < 6 && Date.now() < deadline) {
      for (const path of ["/api/health", "/", "/api/auth/me"]) {
        try {
          const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(500) });
          seen.push({
            path,
            status: response.status,
            contentType: response.headers.get("content-type"),
            text: await response.text(),
          });
        } catch {
          // workerd is not listening yet
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const failure = await starting;
    expect(failure).toBeInstanceOf(AppStartupError);
    expect(seen.length).toBeGreaterThanOrEqual(6);
    for (const entry of seen) {
      expect(entry.status, entry.path).toBe(503);
      expect(entry.contentType).toContain("application/json");
      expect(JSON.parse(entry.text)).toEqual({
        error: { code: "configuration_error", message: "The server is not configured correctly." },
      });
      expect(entry.text).not.toMatch(/SMTP|MAIL|192\.0\.2\.10/);
    }
    const logs = (failure as AppStartupError).message;
    expect(logs.match(/mail configuration invalid/g)).toHaveLength(1);
  }, 30_000);

  describe("through workerd's --env-file parser", () => {
    // The harness writes `NAME=value` lines, so a value that carries its own
    // double quotes reaches workerd quoted, as an operator would write it.
    const quoted = (value: string): string => `"${value}"`;

    async function startupFailure(env: Record<string, string>): Promise<string> {
      const failure = await startApp({ env, startupTimeoutMs: 3_000 }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(AppStartupError);
      return (failure as AppStartupError).message;
    }

    it("keeps a double-quoted password that contains # and spaces whole", async () => {
      // A value cut at `#` or trimmed would still boot, so prove it from the other side: the
      // limit is 255 characters, and a quoted 256-character password with `#` near the front
      // is rejected as too long only when the parser kept every character.
      const base = { ...MAIL_ENV, MAIL_FROM: quoted("Confab <noreply@example.test>") };
      const intact = ` p#ss w0rd # ${"x".repeat(255 - 14)} `;
      expect(intact.length).toBe(255);
      const app = await startApp({ env: { ...base, SMTP_PASSWORD: quoted(intact) } });
      await app.stop();

      const text = await startupFailure({ ...base, SMTP_PASSWORD: quoted(`${intact}y`) });
      expect(text).toContain("SMTP_PASSWORD");
      expect(text).toContain("1 to 255 characters");
      expect(text).not.toContain("p#ss");
    }, 60_000);

    it("keeps the display name in a double-quoted MAIL_FROM", async () => {
      const app = await startApp({ env: { ...MAIL_ENV, MAIL_FROM: quoted("Confab Chat <noreply@example.test>") } });
      await app.stop();
    }, 30_000);

    it("loses an unquoted password that starts with #, which is why the docs say to quote it", async () => {
      const text = await startupFailure({ ...MAIL_ENV, SMTP_PASSWORD: "#looks-like-a-comment" });
      expect(text).toContain("SMTP_USERNAME");
      expect(text).toContain("SMTP_PASSWORD must be set too");
      expect(text).not.toContain("looks-like-a-comment");
    }, 30_000);
  });
});
