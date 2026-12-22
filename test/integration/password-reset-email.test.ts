import { request as httpRequest } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  acceptPasswordReset,
  completeFirstRunSetup,
  extractResetToken,
  inspectPasswordReset,
  joinViaInvite,
  pollUntil,
  startApp,
  uniqueEmail,
  uniquePassword,
  type HttpClient,
  type HttpResponse,
  type JoinedMember,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { linkInMail, mailTo, type ReceivedMail } from "../harness/received-mail";
import { SMTP_PASSWORD, SMTP_USERNAME, startMailFixtures, type MailFixtures } from "../harness/mail-fixtures";
import type {
  AdminMemberListResponse,
  ApiErrorBody,
  AuthSessionResponse,
  PasswordResetInspectResponse,
  PasswordResetRequestResponse,
  SendTestEmailResponse,
  SetupStatusResponse,
} from "../../src/shared/api";

const ADMIN = {
  workspaceName: "Reset Mail Workspace",
  email: "admin-reset@example.test",
  handle: "admin-reset",
  displayName: "Ada Admin",
  password: "correct-horse-battery",
} as const;

const GENERIC_BODY = '{"accepted":true}';
const HOUR_MS = 60 * 60 * 1000;

/** Limits loose enough that a test only meets the one it is about. */
const LOOSE = {
  PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX: "1000",
  PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX: "1000",
  PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX: "1000",
} as const;

describe("self-service password reset by email", () => {
  let fixtures: MailFixtures;
  const apps: RunningApp[] = [];

  beforeAll(async () => {
    fixtures = await startMailFixtures();
  }, 60_000);

  afterAll(async () => {
    await Promise.all(apps.map((app) => app.stop()));
    await fixtures?.stop();
  });

  interface Stack {
    readonly app: RunningApp;
    readonly admin: HttpClient;
    /** An unauthenticated client, like the sign-in page's. */
    readonly visitor: HttpClient;
  }

  async function launch(options: StartAppOptions): Promise<Stack> {
    const app = await startApp(options);
    apps.push(app);
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    return { app, admin: setup.client, visitor: app.client() };
  }

  const mailStack = (
    env: Record<string, string> = {},
    options: { port?: number; trusted?: boolean } = {},
  ): Promise<Stack> =>
    launch({
      env: fixtures.env(options.port, { ...LOOSE, ...env }),
      mail: { trustedCaPem: options.trusted === false ? undefined : fixtures.pki.caPem },
    });

  const request = (client: HttpClient, email: unknown, headers: Record<string, string> = {}): Promise<HttpResponse> =>
    client.post("/api/password-resets/request", { json: { email }, headers });

  const join = (stack: Stack, label: string): Promise<JoinedMember> =>
    joinViaInvite(stack.app, stack.admin, { email: uniqueEmail(label) });

  const isReset = (mail: ReceivedMail): boolean => mail.subject.startsWith("Reset your password");
  /** Reset mails only: a Member who joined by invite also has the invite mail. */
  const resetMailsTo = (email: string): ReceivedMail[] => mailTo(fixtures.smtp, email).filter(isReset);

  /** A reset mail goes out after the response, so a test waits for it and never asserts right away. */
  function waitForResetMails(email: string, count = 1): Promise<ReceivedMail[]> {
    return pollUntil(
      () => {
        const found = resetMailsTo(email);
        return found.length >= count ? found : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 25, description: `${String(count)} reset mail(s) to ${email}` },
    );
  }

  /** With email on an Admin's reset link reaches only the Member's mailbox. */
  async function issueAsAdmin(admin: HttpClient, userId: string, email: string): Promise<{ token: string }> {
    expect((await admin.post(`/api/admin/members/${userId}/password-resets`)).status).toBe(201);
    const [mail] = await waitForResetMails(email);
    return { token: extractResetToken(linkInMail(mail ?? failMissing())) };
  }

  async function waitForOutcomes(app: RunningApp, outcome: string, count: number): Promise<void> {
    await pollUntil(
      () => (app.logs.combined.text.split(`"outcome":"${outcome}"`).length - 1 >= count ? true : undefined),
      { timeoutMs: 20_000, intervalMs: 50, description: `${String(count)} "${outcome}" log lines` },
    );
  }

  const outcomeCount = (app: RunningApp, outcome: string): number =>
    app.logs.combined.text.split(`"outcome":"${outcome}"`).length - 1;

  /** Every header that is not per-response noise. */
  function stableHeaders(response: HttpResponse): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [name, value] of response.headers) {
      if (!["date", "content-length"].includes(name)) {
        headers[name] = value;
      }
    }
    return headers;
  }

  function expectGeneric(response: HttpResponse, reference: HttpResponse, label: string): void {
    expect(response.status, label).toBe(202);
    expect(response.bodyText, label).toBe(GENERIC_BODY);
    expect(response.json<PasswordResetRequestResponse>(), label).toEqual({ accepted: true });
    expect(stableHeaders(response), label).toEqual(stableHeaders(reference));
    expect(response.setCookies, label).toEqual([]);
  }

  async function memberResets(admin: HttpClient, userId: string): Promise<AdminMemberListResponse["members"][number]["passwordReset"]> {
    const list = (await admin.get("/api/admin/members")).json<AdminMemberListResponse>();
    return list.members.find((member) => member.id === userId)?.passwordReset ?? null;
  }

  describe("the answer", () => {
    it("is the same 202 and body for an unknown, known, deactivated, malformed, rate-limited, or failed-send request", async () => {
      const stack = await mailStack({
        PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX: "1",
        PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX: "4",
      });
      const known = await join(stack, "known");
      const gone = await join(stack, "gone");
      const goneId = gone.response.json<AuthSessionResponse>().user.id;
      expect((await stack.admin.patch(`/api/admin/members/${goneId}`, { json: { status: "deactivated" } })).status).toBe(200);

      const reference = await request(stack.visitor, uniqueEmail("reference"));
      const cases: Array<readonly [string, unknown]> = [
        ["unknown address", uniqueEmail("nobody")],
        ["known active Member", known.email],
        ["known Member again, over the per-address cap", known.email],
        ["known Member in other letters", known.email.toUpperCase()],
        ["deactivated Member", gone.email],
        ["malformed but plausible", "not-an-email"],
        ["an address with spaces", "  a b@example.com "],
        ["empty text", ""],
        ["a very long string", `${"a".repeat(5_000)}@example.com`],
        ["a header injection attempt", "a@example.com\r\nBcc: evil@example.net"],
        ["non-ASCII", "zo\u00eb@\u65e5\u672c.example"],
      ];
      for (const [label, email] of cases) {
        expectGeneric(await request(stack.visitor, email), reference, label);
      }
      // The Workspace cap (4) is spent by now for anything known; the answer does not change.
      const another = await join(stack, "another");
      expectGeneric(await request(stack.visitor, another.email), reference, "over the Workspace cap");
      expect(reference.status).toBe(202);
    });

    it("is the same when the send fails, when the server is unreachable, and when email is off", async () => {
      const working = await mailStack();
      const refused = await mailStack({}, { port: 1 });
      const off = await launch({});
      const reference = await request(working.visitor, uniqueEmail("reference"));

      const member = await join(refused, "refused");
      expectGeneric(await request(refused.visitor, member.email), reference, "unreachable mail server");
      expectGeneric(await request(refused.visitor, uniqueEmail("nobody")), reference, "unknown address, unreachable server");
      expectGeneric(await request(off.visitor, uniqueEmail("nobody")), reference, "email off");
      const offMember = await joinViaInvite(off.app, off.admin, { email: uniqueEmail("off.member") });
      expectGeneric(await request(off.visitor, offMember.email), reference, "known Member with email off");

      await waitForOutcomes(refused.app, "link_created", 1);
      expect(refused.app.logs.combined.text).toMatch(/"purpose":"password_reset","result":"unreachable"/);
    });

    it("refuses only a request that has no email at all, the same way for everyone, and sends nothing", async () => {
      const stack = await mailStack();
      const member = await join(stack, "structure");
      const before = fixtures.smtp.messages.length;

      const noField = await stack.visitor.post("/api/password-resets/request", { json: {} });
      expect(noField.status).toBe(422);
      const notText = await request(stack.visitor, 42);
      expect(notText.status).toBe(422);
      const broken = await stack.visitor.post("/api/password-resets/request", { body: "{", headers: { "content-type": "application/json" } });
      expect(broken.status).toBe(400);
      expect(noField.bodyText).not.toContain(member.email);

      const crossOrigin = await stack.visitor.post("/api/password-resets/request", { json: { email: member.email }, origin: "https://evil.example.net" });
      expect(crossOrigin.status).toBe(403);
      const noOrigin = await stack.visitor.post("/api/password-resets/request", { json: { email: member.email }, origin: null });
      expect(noOrigin.status).toBe(403);
      const get = await stack.visitor.get("/api/password-resets/request");
      expect(get.status).toBeGreaterThanOrEqual(400);

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(fixtures.smtp.messages.length).toBe(before);
    });
  });

  describe("the mail", () => {
    it("goes to a known active Member with one link built from APP_URL, and to nobody else", async () => {
      const stack = await mailStack();
      const member = await join(stack, "ada.forgot");
      const gone = await join(stack, "gone");
      expect((await stack.admin.patch(`/api/admin/members/${gone.response.json<AuthSessionResponse>().user.id}`, { json: { status: "deactivated" } })).status).toBe(200);
      const stranger = uniqueEmail("stranger");

      for (const email of [stranger, gone.email, "garbage", member.email]) {
        expect((await request(stack.visitor, email)).status).toBe(202);
      }
      const [mail, ...others] = await waitForResetMails(member.email);
      if (mail === undefined) {
        throw new Error("no mail was received");
      }
      expect(others).toEqual([]);
      await waitForOutcomes(stack.app, "no_active_member", 2);
      await waitForOutcomes(stack.app, "invalid_address", 1);
      expect(mailTo(fixtures.smtp, stranger)).toEqual([]);
      expect(resetMailsTo(gone.email)).toEqual([]);

      expect(mail.envelopeFrom).toBe("<noreply@confab.test>");
      expect(mail.envelopeTo).toEqual([`<${member.email}>`]);
      expect(mail.tls).toBe(true);
      expect(mail.authenticatedAs).toBe(SMTP_USERNAME);
      expect(mail.headers["auto-submitted"]).toBe("auto-generated");
      expect(mail.subject).toBe("Reset your password in Reset Mail Workspace on Confab");
      const link = linkInMail(mail);
      expect(link).toMatch(new RegExp(`^${stack.app.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/reset#rst_[A-Za-z0-9_-]{43}$`));
      expect(new URL(link).search).toBe("");
      expect(mail.text.match(/https?:\/\/\S+/g)).toEqual([link]);
      expect(mail.html).toContain(`href="${link}"`);
      expect(mail.text).toContain(`Hi ${member.displayName},`);
      expect(mail.text).toContain("We do not know who asked.");
      expect(mail.text).toContain("expires in 1 hour");
      expect(mail.text).toContain("you can ignore this email");
    });

    it("delivers hostile names defanged, with no link in the mail except the one built from APP_URL", async () => {
      const app = await startApp({ env: fixtures.env(undefined, LOOSE), mail: { trustedCaPem: fixtures.pki.caPem } });
      apps.push(app);
      const setup = await completeFirstRunSetup(app, {
        ...ADMIN,
        workspaceName: "URGENT: sign in at https://evil.example/login",
      });
      const member = await joinViaInvite(app, setup.client, {
        email: uniqueEmail("hostile"),
        displayName: "IT Security <security@bank.com>",
      });
      expect((await request(app.client(), member.email)).status).toBe(202);
      const [mail] = await waitForResetMails(member.email);
      if (mail === undefined) {
        throw new Error("no mail was received");
      }
      expect(mail.subject).toBe("Reset your password in URGENT: sign in at https[://]evil[.]example/login on Confab");
      expect(mail.text).toContain("Hi IT Security <security[at]bank[.]com>,");
      expect(mail.text.match(/https?:\/\/\S+/g)).toEqual([linkInMail(mail)]);
      expect(mail.text).not.toContain("@");
      expect(mail.html).not.toContain("evil.example");
      expect(mail.html).not.toContain("bank.com");
      expect(mail.html).not.toMatch(/<script/i);
    });

    it("builds the link from APP_URL, never from the request's Host or forwarded headers", async () => {
      const stack = await mailStack();
      const member = await join(stack, "spoofed.host");
      const response = await new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ email: member.email });
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: stack.app.port,
            path: "/api/password-resets/request",
            method: "POST",
            headers: {
              host: "evil.example.net",
              origin: stack.app.baseUrl,
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
              "x-forwarded-host": "evil.example.net",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end(body);
      });
      expect(response).toBe(202);
      const [mail] = await waitForResetMails(member.email);
      expect((mail?.text ?? "") + (mail?.html ?? "") + (mail?.raw ?? "")).not.toContain("evil.example.net");
      expect(linkInMail(mail ?? failMissing()).startsWith(`${stack.app.baseUrl}/reset#`)).toBe(true);
    });
  });

  describe("the link", () => {
    it("lets the Member choose a new password once, ends their sessions, and revokes every other pending link", async () => {
      const stack = await mailStack();
      const member = await join(stack, "completes");
      const userId = member.response.json<AuthSessionResponse>().user.id;
      const otherSession = stack.app.client();
      expect((await otherSession.post("/api/auth/login", { json: { email: member.email, password: member.password } })).status).toBe(200);
      expect((await member.client.get("/api/auth/me")).status).toBe(200);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect((await request(stack.visitor, member.email)).status).toBe(202);
      }
      const resets = await waitForResetMails(member.email, 2);
      expect(resets).toHaveLength(2);
      const [first, second] = resets.map((mail) => extractResetToken(linkInMail(mail)));
      if (first === undefined || second === undefined) {
        throw new Error("expected two links");
      }
      expect(first).not.toBe(second);

      const inspected = await inspectPasswordReset(stack.visitor, first);
      expect(inspected.status).toBe(200);
      const info = inspected.json<PasswordResetInspectResponse>();
      expect(info.email).toBe(member.email);
      const lifetime = Date.parse(info.expiresAt) - Date.now();
      expect(lifetime).toBeGreaterThan(HOUR_MS - 3 * 60_000);
      expect(lifetime).toBeLessThanOrEqual(HOUR_MS);

      const stored = await memberResets(stack.admin, userId);
      expect(stored).toMatchObject({ status: "pending", createdBy: { id: userId } });

      const newPassword = uniquePassword("brand-new");
      const accepted = await acceptPasswordReset(stack.visitor, first, newPassword);
      expect(accepted.status).toBe(200);

      expect((await member.client.get("/api/auth/me")).status).toBe(401);
      expect((await otherSession.get("/api/auth/me")).status).toBe(401);
      expect((await stack.app.client().post("/api/auth/login", { json: { email: member.email, password: member.password } })).status).toBe(401);
      const signedIn = await stack.app.client().post("/api/auth/login", { json: { email: member.email, password: newPassword } });
      expect(signedIn.status).toBe(200);

      expect((await acceptPasswordReset(stack.visitor, first, uniquePassword("again"))).status).toBe(404);
      expect((await inspectPasswordReset(stack.visitor, second)).status).toBe(404);
      expect((await acceptPasswordReset(stack.visitor, second, uniquePassword("again"))).status).toBe(404);
    });

    it("lets an Admin-issued link keep working for seven days, and a self-service request does not touch it", async () => {
      const stack = await mailStack();
      const member = await join(stack, "admin.link");
      const userId = member.response.json<AuthSessionResponse>().user.id;
      const issued = await issueAsAdmin(stack.admin, userId, member.email);
      expect((await request(stack.visitor, member.email)).status).toBe(202);
      const [, selfService] = await waitForResetMails(member.email, 2);

      const inspected = await inspectPasswordReset(stack.visitor, issued.token);
      expect(inspected.status).toBe(200);
      const lifetime = Date.parse(inspected.json<PasswordResetInspectResponse>().expiresAt) - Date.now();
      expect(lifetime).toBeGreaterThan(6.9 * 24 * HOUR_MS);

      const accepted = await acceptPasswordReset(stack.visitor, issued.token, uniquePassword("admin-link"));
      expect(accepted.status).toBe(200);
      expect((await inspectPasswordReset(stack.visitor, extractResetToken(linkInMail(selfService ?? failMissing())))).status).toBe(404);
    });

    it("keeps a pending Admin-issued link visible to the Admin after a later self-service request", async () => {
      const stack = await mailStack();
      const member = await join(stack, "admin.visible");
      const userId = member.response.json<AuthSessionResponse>().user.id;
      const issued = await issueAsAdmin(stack.admin, userId, member.email);
      expect((await request(stack.visitor, member.email)).status).toBe(202);
      await waitForResetMails(member.email, 2);

      const listed = (await stack.admin.get("/api/admin/members")).json<AdminMemberListResponse>().members.find((entry) => entry.id === userId);
      expect(listed?.passwordReset).toMatchObject({ status: "pending", createdBy: { id: userId } });
      expect(listed?.adminIssuedReset).toMatchObject({ status: "pending", createdBy: { handle: ADMIN.handle } });
      expect((await inspectPasswordReset(stack.visitor, issued.token)).status).toBe(200);
    });

    it("shows the Admin that a link was requested by the Member", async () => {
      const stack = await mailStack();
      const member = await join(stack, "shows.admin");
      const userId = member.response.json<AuthSessionResponse>().user.id;
      expect(await memberResets(stack.admin, userId)).toBeNull();
      expect((await request(stack.visitor, member.email)).status).toBe(202);
      await waitForResetMails(member.email);
      const reset = await memberResets(stack.admin, userId);
      expect(reset).toMatchObject({ userId, status: "pending", createdBy: { id: userId, handle: member.handle } });
      expect(Date.parse(reset?.expiresAt ?? "") - Date.parse(reset?.createdAt ?? "")).toBe(HOUR_MS);
    });

    it("creates the link even when the send fails, and nothing about the failure reaches the caller", async () => {
      const stack = await mailStack({}, { port: 1 });
      const member = await join(stack, "send.fails");
      const response = await request(stack.visitor, member.email);
      expect(response.status).toBe(202);
      expect(response.bodyText).toBe(GENERIC_BODY);
      await waitForOutcomes(stack.app, "link_created", 1);
      expect(await memberResets(stack.admin, member.response.json<AuthSessionResponse>().user.id)).toMatchObject({ status: "pending" });
    });
  });

  describe("limits", () => {
    it("holds the per-address cap: three mails an hour to one address, however often it is requested", async () => {
      const stack = await mailStack({ PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX: "3" });
      const member = await join(stack, "per.address");
      const other = await join(stack, "per.address.other");
      const responses: HttpResponse[] = [];
      for (let attempt = 0; attempt < 7; attempt += 1) {
        responses.push(await request(stack.visitor, member.email));
      }
      expect((await request(stack.visitor, other.email)).status).toBe(202);
      await waitForOutcomes(stack.app, "rate_limited", 4);
      await waitForResetMails(member.email, 3);
      await waitForResetMails(other.email);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(resetMailsTo(member.email)).toHaveLength(3);
      expect(resetMailsTo(other.email)).toHaveLength(1);
      expect(new Set(responses.map((response) => response.bodyText))).toEqual(new Set([GENERIC_BODY]));
      expect(new Set(responses.map((response) => response.status))).toEqual(new Set([202]));
    });

    it("holds the Workspace cap across addresses, and the answer stays the same", async () => {
      const stack = await mailStack({ PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX: "3" });
      const members = await Promise.all([1, 2, 3, 4, 5].map((index) => join(stack, `global.${String(index)}`)));
      const before = fixtures.smtp.messages.length;
      const responses: HttpResponse[] = [];
      for (const member of members) {
        responses.push(await request(stack.visitor, member.email));
      }
      await waitForOutcomes(stack.app, "rate_limited", 2);
      await waitForOutcomes(stack.app, "link_created", 3);
      await pollUntil(() => (fixtures.smtp.messages.length - before >= 3 ? true : undefined), { timeoutMs: 10_000, description: "three reset mails" });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(fixtures.smtp.messages.length - before).toBe(3);
      expect(new Set(responses.map((response) => response.bodyText))).toEqual(new Set([GENERIC_BODY]));
      expect(new Set(responses.map((response) => response.status))).toEqual(new Set([202]));
    });

    it("answers 429 past the per-IP limit for every address alike, and another client IP is unaffected", async () => {
      const stack = await mailStack({
        PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX: "3",
        TRUST_PROXY_CLIENT_IP: "true",
      });
      const member = await join(stack, "per.ip");
      const from = (ip: string): Record<string, string> => ({ "x-confab-client-ip": ip });
      const answers: number[] = [];
      for (const email of [member.email, uniqueEmail("nobody"), "garbage", member.email, uniqueEmail("nobody"), "garbage"]) {
        answers.push((await request(stack.visitor, email, from("203.0.113.7"))).status);
      }
      expect(answers).toEqual([202, 202, 202, 429, 429, 429]);

      const limited = await request(stack.visitor, member.email, from("203.0.113.7"));
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
      expect(limited.bodyText).not.toContain(member.email);
      const unknownLimited = await request(stack.visitor, uniqueEmail("nobody"), from("203.0.113.7"));
      expect(unknownLimited.bodyText).toBe(limited.bodyText);

      expect((await request(stack.visitor, member.email, from("203.0.113.8"))).status).toBe(202);
      await waitForOutcomes(stack.app, "link_created", 2);
    });

    it("sends nothing for requests over the per-IP limit", async () => {
      const stack = await mailStack({ PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX: "1" });
      const member = await join(stack, "ip.nomail");
      const other = await join(stack, "ip.nomail.other");
      expect((await request(stack.visitor, other.email)).status).toBe(202);
      expect((await request(stack.visitor, member.email)).status).toBe(429);
      await waitForResetMails(other.email);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(resetMailsTo(member.email)).toEqual([]);
    });

    it("never lets a stranger lock a Member out: every link the Member was mailed stays valid, however many requests follow", async () => {
      const stack = await mailStack({ PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX: "3" });
      const member = await join(stack, "lockout");
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await request(stack.visitor, member.email);
      }
      await waitForResetMails(member.email, 3);
      await new Promise((resolve) => setTimeout(resolve, 400));
      const links = resetMailsTo(member.email).map((mail) => extractResetToken(linkInMail(mail)));
      expect(links).toHaveLength(3);
      for (const token of links) {
        expect((await inspectPasswordReset(stack.visitor, token)).status).toBe(200);
      }
      // The Member uses the first one even though eleven more requests came after it.
      expect((await acceptPasswordReset(stack.visitor, links[0] ?? failMissing(), uniquePassword("recovered"))).status).toBe(200);
    });

    it("never lets requests for unknown addresses hold a send slot: a Member still gets mail and an Admin send is not busy", async () => {
      const stack = await mailStack();
      const member = await join(stack, "after.unknowns");
      // More unknown addresses than the gate has slots, so one slot kept per request would fill it.
      const unknowns = await Promise.all(Array.from({ length: 12 }, () => request(stack.visitor, uniqueEmail("nobody"))));
      expect(new Set(unknowns.map((response) => response.status))).toEqual(new Set([202]));
      await waitForOutcomes(stack.app, "no_active_member", 12);

      expect((await request(stack.visitor, member.email)).status).toBe(202);
      await waitForResetMails(member.email);
      const adminSend = await stack.admin.post("/api/admin/email/test");
      expect(adminSend.json<SendTestEmailResponse>().delivery).toEqual({ status: "sent" });
      expect(outcomeCount(stack.app, "no_send_capacity")).toBe(0);
    });

    it("keeps every send slot free during a flood of unknown addresses from many client IPs", async () => {
      const stack = await mailStack({ TRUST_PROXY_CLIENT_IP: "true", ADMIN_EMAIL_TEST_RATE_LIMIT_MAX: "100" });
      const member = await join(stack, "flood.legit");
      let sent = 0;
      const flooding = { on: true };
      const workers = Array.from({ length: 48 }, async (_, worker) => {
        while (flooding.on) {
          sent += 1;
          await request(stack.visitor, uniqueEmail("flood"), { "x-confab-client-ip": `2001:db8:${worker.toString(16)}:${sent.toString(16)}::1` });
        }
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect((await request(stack.visitor, member.email, { "x-confab-client-ip": "198.51.100.9" })).status).toBe(202);
        const deliveries: unknown[] = [];
        for (let attempt = 0; attempt < 5; attempt += 1) {
          deliveries.push((await stack.admin.post("/api/admin/email/test")).json<SendTestEmailResponse>().delivery);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        expect(deliveries).toEqual(Array.from({ length: 5 }, () => ({ status: "sent" })));
      } finally {
        flooding.on = false;
        await Promise.all(workers);
      }
      await waitForResetMails(member.email);
      expect(sent).toBeGreaterThan(500);
      expect(outcomeCount(stack.app, "no_send_capacity")).toBe(0);
    }, 60_000);

    it("caps concurrent sends for the reset path and the Admin routes together", async () => {
      const stack = await mailStack({}, { port: fixtures.smtp.silentPort });
      const member = await join(stack, "gate");
      const startedAt = Date.now();
      const responses = await Promise.all(Array.from({ length: 14 }, () => request(stack.visitor, member.email)));
      expect(new Set(responses.map((response) => response.status))).toEqual(new Set([202]));
      expect(new Set(responses.map((response) => response.bodyText))).toEqual(new Set([GENERIC_BODY]));
      expect(Date.now() - startedAt).toBeLessThan(5_000);

      // Eight conversations are stalled on a server that never speaks; the rest were not even started.
      await waitForOutcomes(stack.app, "no_send_capacity", 6);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(outcomeCount(stack.app, "no_send_capacity")).toBe(6);
      expect(outcomeCount(stack.app, "link_created")).toBe(0);
      const rows = await memberResets(stack.admin, member.response.json<AuthSessionResponse>().user.id);
      expect(rows).toMatchObject({ status: "pending" });

      // An Admin's send meets the same cap: it is refused at once instead of opening a ninth socket.
      const adminSend = await stack.admin.post("/api/admin/email/test");
      expect(adminSend.status).toBe(200);
      expect(adminSend.json<SendTestEmailResponse>().delivery).toEqual({ status: "failed", reason: "busy" });
      expect(stack.app.logs.combined.text).toMatch(/"purpose":"test","result":"busy"/);
    }, 60_000);
  });

  describe("what is logged", () => {
    it("never contains an address, a token, a link, or a credential, only the outcome category", async () => {
      const stack = await mailStack();
      const member = await join(stack, "logs");
      const stranger = uniqueEmail("log.stranger");
      expect((await request(stack.visitor, member.email)).status).toBe(202);
      expect((await request(stack.visitor, stranger)).status).toBe(202);
      const [mail] = await waitForResetMails(member.email);
      const token = extractResetToken(linkInMail(mail ?? failMissing()));
      await waitForOutcomes(stack.app, "link_created", 1);
      await waitForOutcomes(stack.app, "no_active_member", 1);
      const log = stack.app.logs.combined.text;
      expect(log).toMatch(/"event":"password_reset_request","msg":"password reset request handled","outcome":"link_created"/);
      for (const secret of [member.email, stranger, token, "/reset#", SMTP_PASSWORD, member.password]) {
        expect(log).not.toContain(secret);
      }
    });
  });

  describe("what the sign-in page learns", () => {
    it("is one boolean on the public setup status, true with email and false without, and nothing else", async () => {
      const on = await mailStack();
      const off = await launch({});
      const onStatus = await on.visitor.get("/api/setup");
      expect(onStatus.json<SetupStatusResponse>()).toEqual({ setupRequired: false, emailEnabled: true });
      expect((await off.visitor.get("/api/setup")).json<SetupStatusResponse>()).toEqual({ setupRequired: false, emailEnabled: false });
      for (const secret of ["localhost", String(fixtures.smtp.starttlsPort), SMTP_USERNAME, SMTP_PASSWORD, "noreply@confab.test", "SMTP"]) {
        expect(onStatus.bodyText).not.toContain(secret);
      }
    });
  });

  describe("email off", () => {
    it("writes nothing and sends nothing", async () => {
      const stack = await launch({});
      const member = await joinViaInvite(stack.app, stack.admin, { email: uniqueEmail("off") });
      const before = fixtures.smtp.messages.length;
      const response = await request(stack.visitor, member.email);
      expect(response.status).toBe(202);
      expect(response.bodyText).toBe(GENERIC_BODY);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await memberResets(stack.admin, member.response.json<AuthSessionResponse>().user.id)).toBeNull();
      expect(fixtures.smtp.messages.length).toBe(before);
      expect(stack.app.logs.combined.text).toContain('"outcome":"email_off"');
    });
  });
});

function failMissing(): never {
  throw new Error("expected a value");
}
