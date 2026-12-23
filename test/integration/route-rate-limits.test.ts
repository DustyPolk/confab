import { createHash } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ApiErrorBody, AuthSessionResponse } from "../../src/shared/api";
import type { BotKeyResponse } from "../../src/shared/bots";
import { RATE_LIMIT_POLICIES } from "../../src/worker/config";
import {
  completeFirstRunSetup,
  conversationReadPath,
  joinViaInvite,
  startApp,
  uniquePassword,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
} from "../harness";
import { BACKUP_STATUS_TOKEN, HOW_TO_FIX, WRITE_ROUTES, type WriteRoute } from "../harness/write-routes";

const ADMIN = {
  workspaceName: "Limits Workspace",
  email: "admin-limits@example.test",
  handle: "admin-limits",
  displayName: "Ada Admin",
  password: "correct-horse-battery",
} as const;

/** Every limit at one attempt an hour, so the second request must be refused. */
const ONE_ATTEMPT = Object.fromEntries(
  Object.values(RATE_LIMIT_POLICIES).flatMap(({ maxEnvVar, windowEnvVar }) => [
    [maxEnvVar, "1"],
    [windowEnvVar, "3600"],
  ]),
);

const limited = Object.entries(WRITE_ROUTES).flatMap(([route, spec]) =>
  "noLimitBecause" in spec ? [] : [{ route, spec }],
);

function send(
  client: HttpClient,
  route: string,
  { json, file, headers, query = "" }: Exclude<WriteRoute, { noLimitBecause: string }>,
): Promise<HttpResponse> {
  const [method = "", pattern = ""] = route.split(" ");
  const path = pattern.replace(":emoji", encodeURIComponent("👍")).replace(/:\w+/g, "unknown") + query;
  return client.request(
    method,
    path,
    file === undefined ? { json, headers } : { body: file.bytes, headers: file.headers },
  );
}

describe("every route that changes something or searches has a rate limit", () => {
  let app: RunningApp;
  let admin: HttpClient;
  let bob: HttpClient;
  /** For the routes of bots' programs, which count for the bot whose key it is. */
  let botHeaders: Record<string, string>;

  beforeAll(async () => {
    app = await startApp({
      env: {
        ...ONE_ATTEMPT,
        // Both are off by default, and their routes answer before they count when off.
        PUSH_NOTIFICATIONS: "true",
        PUSH_EXTRA_HOSTS: "push.invalid",
        SMTP_HOST: "smtp.invalid",
        MAIL_FROM: "confab@example.test",
        BACKUP_STATUS_TOKEN_SHA256: createHash("sha256").update(BACKUP_STATUS_TOKEN).digest("hex"),
      },
    });
    admin = (await completeFirstRunSetup(app, ADMIN)).client;
    // Makes the server's push key, which a test notification needs.
    expect((await admin.get("/api/push")).status).toBe(200);
    const password = uniquePassword("bob");
    bob = (
      await joinViaInvite(app, admin, {
        email: "bob-limits@example.test",
        handle: "bob-limits",
        displayName: "Bob",
        password,
      })
    ).client;
    // Bob's bot, so that the Admin's budgets stay unused.
    const made = await bob.post("/api/bots", {
      json: { displayName: "Limits", handle: "limits-bot", password },
    });
    expect(made.status, made.bodyText).toBe(201);
    botHeaders = { authorization: `Bearer ${made.json<BotKeyResponse>().key}` };
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  });

  it.each(limited.filter(({ route }) => route !== "POST /api/setup"))("$route", async ({ route, spec }) => {
    const forBot = route.includes(" /api/bot/");
    await expectLimited(admin, route, forBot ? { ...spec, headers: botHeaders } : spec);
  });

  it("POST /api/setup, which closes once setup is done", async () => {
    const unset = await startApp({ env: ONE_ATTEMPT });
    try {
      await expectLimited(unset.client(), "POST /api/setup", { json: {} });
    } finally {
      await unset.stop();
    }
  });

  // One route for each budget. The tests above have used up all of the Admin's.
  it.each([
    "POST /api/channels/:channelId/members",
    "POST /api/conversations/:conversationId/read",
    "PUT /api/conversations/:conversationId/notifications",
    "DELETE /api/messages/:messageId",
    "DELETE /api/auth/me/avatar",
    "DELETE /api/push/subscription",
  ])("counts each Member apart for %s", async (route) => {
    const spec = limited.find((entry) => entry.route === route)!.spec;
    expect((await send(admin, route, spec)).status).toBe(429);
    expect((await send(bob, route, spec)).status).not.toBe(429);
  });
});

describe("the limit on marking as read", () => {
  it("is not met by ten marks a second for a minute", async () => {
    const app = await startApp();
    try {
      const { client, response } = await completeFirstRunSetup(app, ADMIN);
      const { id } = response.json<AuthSessionResponse>().generalChannel;
      const statuses = new Set<number>();
      for (let sent = 0; sent < 600; sent += 20) {
        const batch = await Promise.all(
          Array.from({ length: 20 }, () => client.post(conversationReadPath(id), { json: {} })),
        );
        batch.forEach(({ status }) => statuses.add(status));
      }
      expect([...statuses]).toEqual([200]);
    } finally {
      await app.stop();
    }
  });
});

async function expectLimited(
  client: HttpClient,
  route: string,
  spec: Parameters<typeof send>[2],
): Promise<void> {
  const first = await send(client, route, spec);
  const second = await send(client, route, spec);
  if (spec.silent !== undefined) {
    const { within, over } = spec.silent;
    expect([first.status, second.status], `${route}\n${HOW_TO_FIX}\n`).toEqual([within, over]);
    return;
  }
  const { error } = second.json<Partial<ApiErrorBody>>();
  expect(
    [second.status, error?.code],
    `${route} was sent twice with every limit set to 1. It answered ${first.status} ${first.bodyText} and then ${second.status} ${second.bodyText}, not 429. A 422 means that its entry needs a valid body. Any other answer means that it has no limit, or counts too late.\n${HOW_TO_FIX}\n`,
  ).toEqual([429, "rate_limited"]);
  expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
}
