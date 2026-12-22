import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ApiErrorBody, AuthSessionResponse, OpeningResponse } from "../../src/shared/api";
import type {
  ConfirmTwoFactorResponse,
  StartTwoFactorResponse,
  TwoFactorState,
} from "../../src/shared/two-factor";
import {
  acceptPasswordReset,
  completeFirstRunSetup,
  connectRealtime,
  createInvite,
  createPasswordReset,
  extractResetToken,
  joinViaInvite,
  pollUntil,
  startApp,
  uniqueEmail,
  uniqueHandle,
  uniquePassword,
  waitForRealtimeEvent,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { createAuthenticator, type Authenticator } from "../harness/authenticator";
import { startMailFixtures } from "../harness/mail-fixtures";
import { linkInMail, mailTo } from "../harness/received-mail";
import { findDataDirBytes } from "./data-dir";

/** Two-factor sign-in (rule S15, ADR-0014). */

const PATH = "/api/auth/me/two-factor";
const errorCode = (response: HttpResponse): string => response.json<ApiErrorBody>().error.code;
const stateOf = async (client: HttpClient): Promise<TwoFactorState> => {
  const response = await client.get(PATH);
  expect(response.status).toBe(200);
  return response.json<TwoFactorState>();
};
const noticesOf = async (client: HttpClient): Promise<string[]> =>
  (await stateOf(client)).notices.map(({ kind }) => kind);

interface Person {
  readonly client: HttpClient;
  readonly id: string;
  readonly email: string;
  readonly handle: string;
  password: string;
}

interface Protected extends Person {
  readonly authenticator: Authenticator;
  readonly secret: string;
  readonly recoveryCodes: string[];
}

async function join(app: RunningApp, admin: HttpClient, label: string): Promise<Person> {
  const joined = await joinViaInvite(app, admin, {
    email: uniqueEmail(label),
    handle: uniqueHandle(label),
  });
  return {
    client: joined.client,
    id: joined.response.json<AuthSessionResponse>().user.id,
    email: joined.email,
    handle: joined.handle,
    password: joined.password,
  };
}

async function turnOn(person: Person): Promise<Protected> {
  const started = await person.client.post(PATH, { json: { password: person.password } });
  expect(started.status).toBe(200);
  const { secret } = started.json<StartTwoFactorResponse>();
  const authenticator = createAuthenticator(secret);
  const confirmed = await person.client.post(`${PATH}/confirm`, {
    json: { code: await authenticator.next() },
  });
  expect(confirmed.status).toBe(200);
  const { recoveryCodes } = confirmed.json<ConfirmTwoFactorResponse>();
  return { ...person, authenticator, secret, recoveryCodes };
}

const signInWith = (
  client: HttpClient,
  { email, password }: Pick<Person, "email" | "password">,
  code?: string,
): Promise<HttpResponse> => client.post("/api/auth/login", { json: { email, password, code } });

function expectNoSession(response: HttpResponse, status: number, code: string): void {
  expect([response.status, errorCode(response)]).toEqual([status, code]);
  expect(response.setCookies).toEqual([]);
}

describe("two-factor sign-in", () => {
  let app: RunningApp;
  let admin: Person;

  beforeAll(async () => {
    app = await startApp({
      env: { TRUST_PROXY_CLIENT_IP: "true", INVITE_ACCEPT_RATE_LIMIT_MAX: "100", ADMIN_INVITE_RATE_LIMIT_MAX: "100" },
    });
    const password = uniquePassword("two-factor-admin");
    const setup = await completeFirstRunSetup(app, { password });
    const { user } = setup.response.json<AuthSessionResponse>();
    admin = { client: setup.client, id: user.id, email: user.email, handle: user.handle, password };
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  });

  const member = (label: string): Promise<Person> => join(app, admin.client, label);
  let lastIp = 0;
  /** A browser that is not signed in, at an address of its own. */
  const visitor = (): HttpClient => {
    lastIp += 1;
    return app.client({ defaultHeaders: { "x-confab-client-ip": `203.0.113.${lastIp}` } });
  };

  it("turns on with the password and a working code, and then sign-in needs a code", async () => {
    const ana = await member("ana");
    expect(await stateOf(ana.client)).toEqual({ on: false, recoveryCodesLeft: 0, notices: [] });

    const wrongPassword = await ana.client.post(PATH, { json: { password: "not-the-password" } });
    expect([wrongPassword.status, errorCode(wrongPassword)]).toEqual([403, "invalid_current_password"]);

    const started = await ana.client.post(PATH, { json: { password: ana.password } });
    const { secret } = started.json<StartTwoFactorResponse>();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const authenticator = createAuthenticator(secret);
    const code = await authenticator.next();
    const wrongCode = await ana.client.post(`${PATH}/confirm`, {
      json: { code: code === "000000" ? "000001" : "000000" },
    });
    expect([wrongCode.status, errorCode(wrongCode)]).toEqual([403, "two_factor_wrong_code"]);
    // Nothing is on until a code worked.
    expect((await stateOf(ana.client)).on).toBe(false);
    expect((await signInWith(visitor(), ana)).status).toBe(200);

    const confirmed = await ana.client.post(`${PATH}/confirm`, { json: { code } });
    expect(confirmed.status).toBe(200);
    expect(confirmed.headers.get("cache-control")).toContain("no-store");
    const { recoveryCodes } = confirmed.json<ConfirmTwoFactorResponse>();
    expect(new Set(recoveryCodes).size).toBe(10);
    const state = await ana.client.get(PATH);
    expect(state.json<TwoFactorState>()).toMatchObject({ on: true, recoveryCodesLeft: 10 });
    expect(state.bodyText).not.toContain(secret);
    expect(state.bodyText).not.toContain(recoveryCodes[0]);

    const again = await ana.client.post(PATH, { json: { password: ana.password } });
    expect([again.status, errorCode(again)]).toEqual([409, "two_factor_already_on"]);

    const browser = visitor();
    expectNoSession(await signInWith(browser, ana), 401, "two_factor_required");
    expectNoSession(await signInWith(browser, ana, "000000"), 401, "two_factor_wrong_code");
    expect((await browser.get("/api/auth/me")).status).toBe(401);
    // Typed the way the app shows it.
    const next = await authenticator.next();
    expect((await signInWith(browser, ana, `${next.slice(0, 3)} ${next.slice(3)}`)).status).toBe(200);
    expect((await browser.get("/api/auth/me")).status).toBe(200);
  });

  it("can only be confirmed by the session that started it", async () => {
    const abe = await member("abe");
    const other = visitor();
    expect((await signInWith(other, abe)).status).toBe(200);
    const started = await abe.client.post(PATH, { json: { password: abe.password } });
    const { secret } = started.json<StartTwoFactorResponse>();
    const code = await createAuthenticator(secret).next();
    const elsewhere = await other.post(`${PATH}/confirm`, { json: { code } });
    expect([elsewhere.status, errorCode(elsewhere)]).toEqual([409, "two_factor_setup_expired"]);
    expect((await stateOf(abe.client)).on).toBe(false);
  });

  it("takes each app code and each recovery code once", async () => {
    const bob = await turnOn(await member("bob"));
    const code = await bob.authenticator.next();
    expect((await signInWith(visitor(), bob, code)).status).toBe(200);
    expectNoSession(await signInWith(visitor(), bob, code), 401, "two_factor_wrong_code");

    const [first = "", second = ""] = bob.recoveryCodes;
    const both = await Promise.all([signInWith(visitor(), bob, first), signInWith(visitor(), bob, first)]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 401]);
    expect((await stateOf(bob.client)).recoveryCodesLeft).toBe(9);
    expect((await signInWith(visitor(), bob, second.toUpperCase().replaceAll("-", " "))).status).toBe(200);
    expect((await stateOf(bob.client)).recoveryCodesLeft).toBe(8);
  });

  it("does not take a code that was used to turn it on", async () => {
    const person = await member("cara");
    const started = await person.client.post(PATH, { json: { password: person.password } });
    const code = await createAuthenticator(started.json<StartTwoFactorResponse>().secret).next();
    expect((await person.client.post(`${PATH}/confirm`, { json: { code } })).status).toBe(200);
    expectNoSession(await signInWith(visitor(), person, code), 401, "two_factor_wrong_code");
  });

  it("tells someone with a wrong password nothing about it", async () => {
    const on = await turnOn(await member("dan"));
    const off = await member("dee");
    const nobody = { email: uniqueEmail("nobody"), password: "x" };
    const code = await on.authenticator.next();
    const answers = await Promise.all(
      [on, off, nobody].flatMap(({ email }) =>
        [undefined, "000000", code, on.recoveryCodes[0]].map((sent) =>
          signInWith(visitor(), { email, password: "not-the-password" }, sent),
        ),
      ),
    );
    const seen = answers.map(({ status, bodyText, setCookies, headers }) =>
      JSON.stringify([status, bodyText, setCookies, [...headers.keys()].sort()]),
    );
    expect(new Set(seen).size).toBe(1);
    expectNoSession(answers[0]!, 401, "invalid_credentials");
    // None of these attempts used the codes up.
    expect((await signInWith(visitor(), on, code)).status).toBe(200);
    expect((await signInWith(visitor(), on, on.recoveryCodes[0])).status).toBe(200);
  });

  it("limits guesses for each Member across addresses, and recovery codes still work then", async () => {
    const eve = await turnOn(await member("eve"));
    const real = await eve.authenticator.next();
    const guess = real === "000000" ? "000001" : "000000";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expectNoSession(await signInWith(visitor(), eve, guess), 401, "two_factor_wrong_code");
    }
    const limited = await signInWith(visitor(), eve, real);
    expectNoSession(limited, 429, "rate_limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await signInWith(visitor(), eve, eve.recoveryCodes[0])).status).toBe(200);
  });

  it("does not count a code against sign-in when no setup is waiting for one", async () => {
    const gus = await turnOn(await member("gus"));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const refused = await gus.client.post(`${PATH}/confirm`, { json: { code: "000000" } });
      expect([refused.status, errorCode(refused)]).toEqual([409, "two_factor_setup_expired"]);
    }
    expect((await signInWith(visitor(), gus, await gus.authenticator.next())).status).toBe(200);
  });

  it("stays on through a reset link from an Admin, a password change, and deactivation", async () => {
    const fay = await turnOn(await member("fay"));
    const { token } = await createPasswordReset(admin.client, fay.id);
    const browser = visitor();
    fay.password = uniquePassword("fay-reset");
    const reset = await acceptPasswordReset(browser, token, fay.password);
    expect(reset.status).toBe(200);
    expect(reset.setCookies).toEqual([]);
    expect((await browser.get("/api/auth/me")).status).toBe(401);
    expectNoSession(await signInWith(browser, fay), 401, "two_factor_required");
    expect((await signInWith(browser, fay, await fay.authenticator.next())).status).toBe(200);

    const newPassword = uniquePassword("fay-change");
    const changed = await browser.post("/api/auth/me/password", {
      json: { currentPassword: fay.password, newPassword },
    });
    expect(changed.status).toBe(200);
    fay.password = newPassword;
    expectNoSession(await signInWith(visitor(), fay), 401, "two_factor_required");

    for (const status of ["deactivated", "active"]) {
      const updated = await admin.client.patch(`/api/admin/members/${fay.id}`, { json: { status } });
      expect(updated.status).toBe(200);
      expect(updated.bodyText).not.toMatch(/two.?factor/i);
    }
    expectNoSession(await signInWith(visitor(), fay), 401, "two_factor_required");
    // No Invite can make a second way in for the same address.
    await expect(createInvite(admin.client, fay.email)).rejects.toThrow(/409/);
  });

  it("turns off only with the password and a code", async () => {
    const gus = await turnOn(await member("gus"));
    const off = (json: unknown) => gus.client.post(`${PATH}/off`, { json });
    const wrongPassword = await off({ password: "not-the-password", code: gus.recoveryCodes[0] });
    expect([wrongPassword.status, errorCode(wrongPassword)]).toEqual([403, "invalid_current_password"]);
    expect((await off({ password: gus.password })).status).toBe(422);
    const wrongCode = await off({ password: gus.password, code: "000000" });
    expect([wrongCode.status, errorCode(wrongCode)]).toEqual([403, "two_factor_wrong_code"]);
    expect((await stateOf(gus.client)).on).toBe(true);

    expect((await off({ password: gus.password, code: gus.recoveryCodes[0] })).status).toBe(200);
    expect(await stateOf(gus.client)).toMatchObject({ on: false, recoveryCodesLeft: 0 });
    expect((await signInWith(visitor(), gus)).status).toBe(200);
    const again = await off({ password: gus.password, code: gus.recoveryCodes[1] });
    expect([again.status, errorCode(again)]).toEqual([409, "two_factor_not_on"]);
  });

  it("tells the Member's other devices, and only those, until each has seen it", async () => {
    const hal = await member("hal");
    const other = visitor();
    expect((await signInWith(other, hal)).status).toBe(200);
    const socket = await connectRealtime(app, other);
    const stranger = await connectRealtime(app, admin.client);
    const protectedHal = await turnOn(hal);
    await waitForRealtimeEvent(socket, "two-factor.updated");
    expect(await noticesOf(other)).toEqual(["turned_on"]);
    expect(await noticesOf(hal.client)).toEqual([]);
    const opened = (await other.get("/api/opening")).json<OpeningResponse>().opened;
    expect(opened?.twoFactor).toEqual(await stateOf(other));

    const third = visitor();
    expect((await signInWith(third, hal, protectedHal.recoveryCodes[0])).status).toBe(200);
    // It signed in with the second step on, so that is no news to it. Nor is its own code.
    expect(await noticesOf(third)).toEqual([]);
    expect(await noticesOf(hal.client)).toEqual(["recovery_code_used"]);
    const shown = await stateOf(other);
    expect(shown.notices.map(({ kind }) => kind)).toEqual(["recovery_code_used", "turned_on"]);

    const dismissed = await other.post(`${PATH}/notices`, { json: { lastSeenId: shown.notices[0]!.id } });
    expect(dismissed.status).toBe(200);
    expect(await noticesOf(other)).toEqual([]);
    expect(await noticesOf(hal.client)).toEqual(["recovery_code_used"]);

    // A new sign-in learns of a used recovery code too, in case the others were ended.
    const fourth = visitor();
    expect((await signInWith(fourth, hal, await protectedHal.authenticator.next())).status).toBe(200);
    expect(await noticesOf(fourth)).toEqual(["recovery_code_used"]);

    // The session that a password change starts is the same device.
    const newPassword = uniquePassword("hal-change");
    const changed = await third.post("/api/auth/me/password", {
      json: { currentPassword: hal.password, newPassword },
    });
    expect(changed.status).toBe(200);
    expect(await noticesOf(third)).toEqual([]);

    expect(stranger.messages.map((message) => JSON.stringify(message)).join()).not.toContain("two-factor");
    socket.close();
    stranger.close();
  });

  it("answers no one who is not signed in", async () => {
    for (const [method, url] of [
      ["GET", PATH],
      ["POST", PATH],
      ["POST", `${PATH}/confirm`],
      ["POST", `${PATH}/off`],
      ["POST", `${PATH}/notices`],
    ] as const) {
      expect((await visitor().request(method, url, method === "GET" ? {} : { json: {} })).status).toBe(401);
    }
  });
});

it("a self-service reset link does not get past the second step", async () => {
  const fixtures = await startMailFixtures();
  let app: RunningApp | undefined;
  try {
    app = await startApp({ env: fixtures.env(), mail: { trustedCaPem: fixtures.pki.caPem } });
    const setup = await completeFirstRunSetup(app);
    const ivy = await turnOn(await join(app, setup.client, "ivy"));
    const visitor = app.client();
    await visitor.post("/api/password-resets/request", { json: { email: ivy.email } });
    const mail = await pollUntil(
      () => mailTo(fixtures.smtp, ivy.email).find(({ subject }) => subject.startsWith("Reset your password")),
      { timeoutMs: 10_000, description: "the reset mail" },
    );
    ivy.password = uniquePassword("ivy-reset");
    const reset = await acceptPasswordReset(visitor, extractResetToken(linkInMail(mail)), ivy.password);
    expect(reset.status).toBe(200);
    expect(reset.setCookies).toEqual([]);
    expectNoSession(await signInWith(visitor, ivy), 401, "two_factor_required");
    expect((await signInWith(visitor, ivy, await ivy.authenticator.next())).status).toBe(200);
  } finally {
    await app?.stop();
    await fixtures.stop();
  }
}, 60_000);

describe("the operator's setting", () => {
  it("turns it off once, at a restart, and never stops the server", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-two-factor-"));
    let app: RunningApp | undefined;
    const restart = async (turnOffFor?: string): Promise<RunningApp> => {
      await app?.stop();
      const options: StartAppOptions = {
        dataDir,
        env: turnOffFor === undefined ? {} : { TURN_OFF_TWO_FACTOR_FOR: turnOffFor },
      };
      app = await startApp(options);
      expect((await app.client().get("/api/health")).status).toBe(200);
      return app;
    };
    const logged = (running: RunningApp): string[] =>
      running.logs.combined.lines.filter((line) => line.includes("TURN_OFF_TWO_FACTOR_FOR"));
    /** The same browser, on the restarted app's new port. */
    const moved = (running: RunningApp, client: HttpClient): HttpClient => running.client({ jar: client.jar });
    try {
      let running = await restart();
      const setup = await completeFirstRunSetup(running);
      const jan = await turnOn(await join(running, setup.client, "jan"));
      const kim = await turnOn(await join(running, setup.client, "kim"));

      // A name that matches nobody.
      running = await restart("no-such-handle");
      expect(logged(running)).toHaveLength(1);
      expect(JSON.parse(logged(running)[0]!)).toMatchObject({ level: "error", event: "config" });
      expect(logged(running)[0]).not.toContain("no-such-handle");
      expectNoSession(await signInWith(running.client(), jan), 401, "two_factor_required");

      running = await restart(` @${jan.handle.toUpperCase()} `);
      expect(JSON.parse(logged(running)[0]!)).toMatchObject({ level: "warn", userId: jan.id });
      const browser = running.client();
      expect((await signInWith(browser, jan)).status).toBe(200);
      expect(await noticesOf(browser)).toEqual(["turned_off_by_operator"]);
      expect(await noticesOf(moved(running, jan.client))).toEqual(["turned_off_by_operator"]);
      expectNoSession(await signInWith(running.client(), kim), 401, "two_factor_required");

      // Left in place, it does nothing more, however often the server restarts.
      const janAgain = await turnOn({ ...jan, client: browser });
      running = await restart(jan.handle);
      expectNoSession(await signInWith(running.client(), janAgain), 401, "two_factor_required");
      running = await restart(jan.handle);
      expectNoSession(await signInWith(running.client(), janAgain), 401, "two_factor_required");
      expect(JSON.parse(logged(running)[0]!)).toMatchObject({ level: "info" });

      // Removed for one start and set again, it works once more.
      await restart();
      running = await restart(jan.handle);
      expect((await signInWith(running.client(), janAgain)).status).toBe(200);

      await running.stop();
      app = undefined;
      for (const code of [...jan.recoveryCodes, ...kim.recoveryCodes]) {
        expect(findDataDirBytes(dataDir, code)).toBe(false);
        expect(findDataDirBytes(dataDir, code.replaceAll("-", "").toUpperCase())).toBe(false);
      }
      // The key itself is stored: the security model says so.
      expect(findDataDirBytes(dataDir, kim.secret)).toBe(true);
    } finally {
      await app?.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);
});
