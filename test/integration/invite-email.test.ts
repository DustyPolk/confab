import { request as httpRequest } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  acceptInvite,
  completeFirstRunSetup,
  createInvite,
  extractInviteToken,
  joinViaInvite,
  pollUntil,
  startApp,
  uniqueEmail,
  uniqueHandle,
  uniquePassword,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { linkInMail, mailTo } from "../harness/received-mail";
import { SMTP_PASSWORD, SMTP_USERNAME, startMailFixtures, type MailFixtures } from "../harness/mail-fixtures";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  CreateInviteResponse,
  EmailDelivery,
  InviteListResponse,
  InviteSummary,
  ResendInviteResponse,
  SendTestEmailResponse,
} from "../../src/shared/api";

const ADMIN = {
  workspaceName: "Mail Workspace",
  email: "admin-mail@example.test",
  handle: "admin-mail",
  displayName: "Ada Admin",
  password: "correct-horse-battery",
} as const;

const SENT: EmailDelivery = { status: "sent" };

describe("invite emails", () => {
  let fixtures: MailFixtures;
  const apps: RunningApp[] = [];

  beforeAll(async () => {
    fixtures = await startMailFixtures();
  }, 60_000);

  afterAll(async () => {
    await Promise.all(apps.map((app) => app.stop()));
    await fixtures?.stop();
  });

  /** An app launched under the generated config, with email on and pointed at the fake server. */
  async function mailApp(
    env: Record<string, string> = {},
    options: { port?: number; trusted?: boolean } = {},
  ): Promise<{ app: RunningApp; admin: HttpClient }> {
    return launch({
      env: fixtures.env(options.port, env),
      mail: { trustedCaPem: options.trusted === false ? undefined : fixtures.pki.caPem },
    });
  }

  async function launch(options: StartAppOptions): Promise<{ app: RunningApp; admin: HttpClient }> {
    const app = await startApp(options);
    apps.push(app);
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    return { app, admin: setup.client };
  }

  const createViaApi = (client: HttpClient, email: string): Promise<HttpResponse> =>
    client.post("/api/admin/invites", { json: { email } });

  async function inspect(app: RunningApp, token: string): Promise<HttpResponse> {
    return app.client().post("/api/invites/inspect", { json: { token } });
  }

  async function accept(app: RunningApp, token: string, handle = uniqueHandle("m")): Promise<HttpResponse> {
    return acceptInvite(app.client(), token, { handle, displayName: "Invited Person", password: uniquePassword("pw") });
  }

  async function pendingFor(client: HttpClient, email: string): Promise<InviteSummary[]> {
    const list = (await client.get("/api/admin/invites")).json<InviteListResponse>();
    return list.invites.filter((invite) => invite.email === email && invite.status === "pending");
  }

  describe("sending", () => {
    it("emails the invite after creating it, and the message is exactly what the invitee should get", async () => {
      const { app, admin } = await mailApp();
      const email = uniqueEmail("ada.invitee");

      const response = await createViaApi(admin, email);
      expect(response.status).toBe(201);
      const body = response.json<CreateInviteResponse>();
      expect(body.delivery).toEqual(SENT);
      expect(body.invite).toMatchObject({ email, status: "pending" });
      const token = extractInviteToken(body.inviteUrl);

      // An awaited send has finished by the time the response returns.
      const [mail, ...others] = mailTo(fixtures.smtp, email);
      expect(others).toEqual([]);
      if (mail === undefined) {
        throw new Error("no mail was received");
      }
      expect(mail.envelopeFrom).toBe("<noreply@confab.test>");
      expect(mail.envelopeTo).toEqual([`<${email}>`]);
      expect(mail.tls).toBe(true);
      expect(mail.authenticatedAs).toBe(SMTP_USERNAME);
      expect(mail.headers["from"]).toBe("Confab <noreply@confab.test>");
      expect(mail.headers["to"]).toBe(`<${email}>`);
      expect(mail.subject).toBe("You are invited to join Mail Workspace on Confab");
      expect(mail.headers["auto-submitted"]).toBe("auto-generated");

      const link = linkInMail(mail);
      expect(link).toBe(body.inviteUrl);
      expect(link).toBe(`${app.baseUrl}/invite#${token}`);
      expect(new URL(link).search).toBe("");
      expect(mail.html).toContain(`href="${link}"`);
      expect(mail.text).toContain("Ada Admin invited you to join Mail Workspace on Confab.");
      expect(mail.text).toContain("expires in 7 days");
      expect(mail.text).not.toMatch(/[<>]/);
      expect(mail.html).toContain("<strong>Ada Admin</strong>");
      expect(mail.html).toContain("<strong>Mail Workspace</strong>");
    });

    it("emails an invite when the Workspace name and the Admin's display name are the longest allowed, in emoji", async () => {
      const longName = "\u{1F600}".repeat(80);
      const app = await startApp({ env: fixtures.env(), mail: { trustedCaPem: fixtures.pki.caPem } });
      apps.push(app);
      const setup = await completeFirstRunSetup(app, { ...ADMIN, workspaceName: longName, displayName: longName });
      expect(setup.response.status).toBe(201);
      const email = uniqueEmail("emoji.invitee");

      const response = await createViaApi(setup.client, email);
      expect(response.status).toBe(201);
      expect(response.json<CreateInviteResponse>().delivery).toEqual(SENT);
      const [mail] = mailTo(fixtures.smtp, email);
      expect(mail?.subject.endsWith(" on Confab")).toBe(true);
    });

    it("delivers hostile names defanged, with no link in the email except the one built from APP_URL", async () => {
      const app = await startApp({ env: fixtures.env(), mail: { trustedCaPem: fixtures.pki.caPem } });
      apps.push(app);
      const setup = await completeFirstRunSetup(app, {
        ...ADMIN,
        workspaceName: "URGENT: sign in at https://evil.example/login",
        displayName: "IT Security <security@bank.com>",
      });
      expect(setup.response.status).toBe(201);
      const email = uniqueEmail("defanged.invitee");

      const response = await createViaApi(setup.client, email);
      expect(response.json<CreateInviteResponse>().delivery).toEqual(SENT);
      const [mail] = mailTo(fixtures.smtp, email);
      if (mail === undefined) {
        throw new Error("no mail was received");
      }
      expect(mail.subject).toBe("You are invited to join URGENT: sign in at https[://]evil[.]example/login on Confab");
      expect(mail.text).toContain("IT Security <security[at]bank[.]com> invited you to join");
      expect(mail.subject).not.toContain("IT Security");
      expect(mail.text.match(/https?:\/\/\S+/g)).toEqual([linkInMail(mail)]);
      expect(mail.text).not.toContain("@");
      expect(mail.html).not.toContain("evil.example");
      expect(mail.html).not.toContain("bank.com");
    });

    it("lets the invitee follow the emailed link, and keeps the token out of every server log", async () => {
      const { app } = await mailApp().then(async ({ app: started, admin }) => {
        const email = uniqueEmail("follow");
        const response = await createViaApi(admin, email);
        expect(response.json<CreateInviteResponse>().delivery).toEqual(SENT);
        const [mail] = mailTo(fixtures.smtp, email);
        if (mail === undefined) {
          throw new Error("no mail was received");
        }
        const link = new URL(linkInMail(mail));
        // What a browser sends when it follows the link: the fragment never leaves the browser.
        const visit = await started.client().get(`${link.pathname}${link.search}`);
        expect(visit.status).toBe(200);
        expect(visit.headers.get("referrer-policy")).toBe("no-referrer");
        const token = link.hash.slice(1);
        // The SPA then posts the token in a body, never in a URL.
        const inspected = await inspect(started, token);
        expect(inspected.status).toBe(200);
        expect(inspected.json<{ email: string }>().email).toBe(email);
        const accepted = await accept(started, token);
        expect(accepted.status).toBe(201);
        expect(accepted.json<AuthSessionResponse>().user.email).toBe(email);
        expect(started.logs.combined.text).not.toContain(token);
        return { app: started };
      });
      expect(app.logs.combined.text).not.toContain(SMTP_PASSWORD);
    });

    it("builds links from APP_URL, never from the request Host header", async () => {
      const { app, admin } = await mailApp();
      const email = uniqueEmail("spoofed.host");
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const body = JSON.stringify({ email });
        const request = httpRequest(
          {
            host: "127.0.0.1",
            port: app.port,
            path: "/api/admin/invites",
            method: "POST",
            headers: {
              host: "evil.example.net",
              origin: app.baseUrl,
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
              cookie: admin.jar.headerValue() ?? "",
              "x-forwarded-host": "evil.example.net",
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
          },
        );
        request.on("error", reject);
        request.end(body);
      });
      expect(response.status).toBe(201);
      const created = JSON.parse(response.body) as CreateInviteResponse;
      expect(created.delivery).toEqual(SENT);
      expect(created.inviteUrl.startsWith(`${app.baseUrl}/invite#`)).toBe(true);
      const [mail] = mailTo(fixtures.smtp, email);
      if (mail === undefined) {
        throw new Error("no mail was received");
      }
      expect(mail.text + mail.html + mail.raw).not.toContain("evil.example.net");
      expect(linkInMail(mail).startsWith(`${app.baseUrl}/invite#`)).toBe(true);
    });

    it("refuses an address that already belongs to a User and sends nothing", async () => {
      const { app, admin } = await mailApp();
      const member = await joinViaInvite(app, admin, { email: uniqueEmail("existing") });
      const before = fixtures.smtp.messages.length;
      const response = await createViaApi(admin, member.email);
      expect(response.status).toBe(409);
      expect(response.json<ApiErrorBody>().error.code).toBe("email_taken");
      expect(fixtures.smtp.messages.length).toBe(before);
    });

    it("sends nothing for an invalid address or a malformed body", async () => {
      const { admin } = await mailApp();
      const before = fixtures.smtp.messages.length;
      expect((await createViaApi(admin, "not an address")).status).toBe(422);
      expect((await admin.post("/api/admin/invites", { body: "{", headers: { "content-type": "application/json" } })).status).toBe(400);
      expect(fixtures.smtp.messages.length).toBe(before);
    });
  });

  describe("when the send fails", () => {
    async function expectFailedButUsable(
      app: RunningApp,
      admin: HttpClient,
      reason: string,
      started?: { email: string; response: HttpResponse },
    ): Promise<void> {
      const email = started?.email ?? uniqueEmail(`fails.${reason}`);
      const response = started?.response ?? (await createViaApi(admin, email));
      expect(response.status).toBe(201);
      const body = response.json<CreateInviteResponse>();
      expect(body.delivery).toEqual({ status: "failed", reason });
      for (const secret of [SMTP_PASSWORD, SMTP_USERNAME, "localhost", String(fixtures.smtp.starttlsPort), "noreply@confab.test"]) {
        expect(response.bodyText).not.toContain(secret);
      }
      expect(body.invite.status).toBe("pending");
      expect((await pendingFor(admin, email)).map((invite) => invite.id)).toEqual([body.invite.id]);
      const token = extractInviteToken(body.inviteUrl);
      expect((await inspect(app, token)).status).toBe(200);
      expect((await accept(app, token)).status).toBe(201);
      expect(app.logs.combined.text).toMatch(new RegExp(`"event":"mail","msg":"mail send failed","purpose":"invite","result":"${logKind(reason)}"`));
      for (const secret of [SMTP_PASSWORD, email]) {
        expect(app.logs.combined.text).not.toContain(secret);
      }
    }

    const logKind = (reason: string): string => (reason === "timeout" ? "timeout" : reason);

    it("reports auth_failed when the server rejects the credentials", async () => {
      const { app, admin } = await mailApp({ SMTP_PASSWORD: "wrong-password" });
      await expectFailedButUsable(app, admin, "auth_failed");
    });

    it("reports unreachable when nothing is listening", async () => {
      const { app, admin } = await mailApp({}, { port: 1 });
      await expectFailedButUsable(app, admin, "unreachable");
    });

    it("reports tls_failed when the server's certificate is not trusted", async () => {
      const { app, admin } = await mailApp({}, { trusted: false });
      await expectFailedButUsable(app, admin, "tls_failed");
    });

    it("reports tls_failed when the server answers STARTTLS and then speaks plaintext", async () => {
      const { app, admin } = await mailApp({}, { port: fixtures.smtp.injectPort });
      await expectFailedButUsable(app, admin, "tls_failed");
    });

    it("reports timeout when the server accepts the connection and never speaks", async () => {
      const { app, admin } = await mailApp({}, { port: fixtures.smtp.silentPort });
      const email = uniqueEmail("fails.timeout");
      const pendingCreate = createViaApi(admin, email);
      let finished = false;
      void pendingCreate.then(() => {
        finished = true;
      });

      // While the SMTP conversation is stalled the invite is already committed and the
      // Durable Object keeps answering: the send holds neither its transaction nor its input gate.
      const startedAt = Date.now();
      const listed = await pollUntil(
        async () => ((await pendingFor(admin, email)).length === 1 ? true : undefined),
        { timeoutMs: 5_000, intervalMs: 50, description: "the invite to be listed while its email is stalled" },
      );
      expect(listed).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect((await admin.get("/api/auth/me")).status).toBe(200);
      expect(finished).toBe(false);

      await expectFailedButUsable(app, admin, "timeout", { email, response: await pendingCreate });
    }, 60_000);

    it("never leaves the invite half made: a failed resend still revokes the old link and issues a usable new one", async () => {
      const { app, admin } = await mailApp({}, { port: 1 });
      const email = uniqueEmail("resend.fails");
      const created = (await createViaApi(admin, email)).json<CreateInviteResponse>();
      expect(created.delivery).toEqual({ status: "failed", reason: "unreachable" });
      const resent = await admin.post(`/api/admin/invites/${created.invite.id}/resend`);
      expect(resent.status).toBe(201);
      const body = resent.json<ResendInviteResponse>();
      expect(body.delivery).toEqual({ status: "failed", reason: "unreachable" });
      expect((await inspect(app, extractInviteToken(created.inviteUrl))).status).toBe(404);
      expect((await accept(app, extractInviteToken(body.inviteUrl))).status).toBe(201);
    });
  });

  describe("resend", () => {
    it("revokes the previous link and emails a fresh one for the same address", async () => {
      const { app, admin } = await mailApp();
      const email = uniqueEmail("resend");
      const created = (await createViaApi(admin, email)).json<CreateInviteResponse>();
      const oldToken = extractInviteToken(created.inviteUrl);

      const resent = await admin.post(`/api/admin/invites/${created.invite.id}/resend`);
      expect(resent.status).toBe(201);
      const body = resent.json<ResendInviteResponse>();
      expect(body.delivery).toEqual(SENT);
      expect(body.invite).toMatchObject({ email, status: "pending" });
      expect(body.invite.id).not.toBe(created.invite.id);
      expect(body.revokedInvite).toMatchObject({ id: created.invite.id, status: "revoked" });
      const newToken = extractInviteToken(body.inviteUrl);
      expect(newToken).not.toBe(oldToken);
      expect(body.inviteUrl).toBe(`${app.baseUrl}/invite#${newToken}`);

      const mails = mailTo(fixtures.smtp, email);
      expect(mails).toHaveLength(2);
      expect(linkInMail(mails[0] ?? failMissing())).toBe(created.inviteUrl);
      expect(linkInMail(mails[1] ?? failMissing())).toBe(body.inviteUrl);

      expect((await inspect(app, oldToken)).status).toBe(404);
      expect((await accept(app, oldToken)).status).toBe(404);
      expect((await inspect(app, newToken)).status).toBe(200);

      const list = (await admin.get("/api/admin/invites")).json<InviteListResponse>();
      const forEmail = list.invites.filter((invite) => invite.email === email);
      expect(forEmail.map((invite) => invite.status).sort()).toEqual(["pending", "revoked"]);

      expect((await accept(app, newToken)).status).toBe(201);
    });

    it("lets two concurrent resends of one invite succeed once, with one pending link and one email", async () => {
      const { app, admin } = await mailApp();
      const email = uniqueEmail("race");
      const created = (await createViaApi(admin, email)).json<CreateInviteResponse>();
      const results = await Promise.all([
        admin.post(`/api/admin/invites/${created.invite.id}/resend`),
        admin.post(`/api/admin/invites/${created.invite.id}/resend`),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
      const loser = results.find((result) => result.status === 409);
      expect(loser?.json<ApiErrorBody>().error.code).toBe("invite_not_pending");
      const winner = (results.find((result) => result.status === 201) ?? failMissing()).json<ResendInviteResponse>();

      expect((await pendingFor(admin, email)).map((invite) => invite.id)).toEqual([winner.invite.id]);
      expect(mailTo(fixtures.smtp, email)).toHaveLength(2);
      expect((await inspect(app, extractInviteToken(created.inviteUrl))).status).toBe(404);
      expect((await accept(app, extractInviteToken(winner.inviteUrl))).status).toBe(201);
    });

    it("resends a resent invite's replacement, and refuses used, revoked, expired-as-unknown, and unknown invites", async () => {
      const { app, admin } = await mailApp();
      const before = fixtures.smtp.messages.length;

      const usedEmail = uniqueEmail("used");
      const used = (await createViaApi(admin, usedEmail)).json<CreateInviteResponse>();
      expect((await accept(app, extractInviteToken(used.inviteUrl))).status).toBe(201);
      const revokedEmail = uniqueEmail("revoked");
      const revoked = (await createViaApi(admin, revokedEmail)).json<CreateInviteResponse>();
      expect((await admin.delete(`/api/admin/invites/${revoked.invite.id}`)).status).toBe(200);
      const afterSetup = fixtures.smtp.messages.length;
      expect(afterSetup).toBe(before + 2);

      for (const id of [used.invite.id, revoked.invite.id]) {
        const response = await admin.post(`/api/admin/invites/${id}/resend`);
        expect(response.status).toBe(409);
        expect(response.json<ApiErrorBody>().error.code).toBe("invite_not_pending");
      }
      const unknown = await admin.post("/api/admin/invites/inv_doesnotexist0000/resend");
      expect(unknown.status).toBe(404);
      expect(unknown.json<ApiErrorBody>().error.code).toBe("invite_not_found");
      expect(fixtures.smtp.messages.length).toBe(afterSetup);

      // A chain of resends keeps exactly one pending link.
      const email = uniqueEmail("chain");
      const first = (await createViaApi(admin, email)).json<CreateInviteResponse>();
      const second = (await admin.post(`/api/admin/invites/${first.invite.id}/resend`)).json<ResendInviteResponse>();
      const third = (await admin.post(`/api/admin/invites/${second.invite.id}/resend`)).json<ResendInviteResponse>();
      expect((await pendingFor(admin, email)).map((invite) => invite.id)).toEqual([third.invite.id]);
      expect(mailTo(fixtures.smtp, email)).toHaveLength(3);
    });

    it("refuses to resend when the address has since joined through another invite, and sends nothing", async () => {
      const { app, admin } = await mailApp();
      const email = uniqueEmail("joined.elsewhere");
      const first = (await createViaApi(admin, email)).json<CreateInviteResponse>();
      const second = (await createViaApi(admin, email)).json<CreateInviteResponse>();
      expect((await accept(app, extractInviteToken(second.inviteUrl))).status).toBe(201);
      const before = fixtures.smtp.messages.length;
      const response = await admin.post(`/api/admin/invites/${first.invite.id}/resend`);
      expect(response.status).toBe(409);
      expect(response.json<ApiErrorBody>().error.code).toBe("email_taken");
      expect(fixtures.smtp.messages.length).toBe(before);
    });
  });

  describe("Send test email", () => {
    it("sends a fixed message to the signed-in Admin's own address only, whatever the request says", async () => {
      const { admin } = await mailApp();
      const before = fixtures.smtp.messages.length;
      const response = await admin.post("/api/admin/email/test", {
        json: { to: "victim@example.net", email: "victim@example.net", recipient: "victim@example.net", subject: "pwned", text: "pwned" },
      });
      expect(response.status).toBe(200);
      const body = response.json<SendTestEmailResponse>();
      expect(body).toEqual({ recipient: ADMIN.email, delivery: SENT });

      const sent = fixtures.smtp.messages.slice(before);
      expect(sent).toHaveLength(1);
      const [mail] = mailTo(fixtures.smtp, ADMIN.email).slice(-1);
      if (mail === undefined) {
        throw new Error("no mail was received");
      }
      expect(mail.envelopeTo).toEqual([`<${ADMIN.email}>`]);
      expect(mail.headers["to"]).toBe(`<${ADMIN.email}>`);
      expect(mail.headers["from"]).toBe("Confab <noreply@confab.test>");
      expect(mail.subject).toBe("Confab test email");
      expect(mail.text).toContain("test message from Mail Workspace on Confab");
      expect(mail.text).toContain("Ada Admin asked for it");
      expect(mail.text + mail.html).not.toContain("pwned");
      expect(mail.text).not.toMatch(/https?:/);
      expect(mailTo(fixtures.smtp, "victim@example.net")).toEqual([]);
    });

    it("reports a typed failure for the common misconfigurations", async () => {
      const cases: ReadonlyArray<readonly [string, Record<string, string>, { port?: number; trusted?: boolean }]> = [
        ["auth_failed", { SMTP_PASSWORD: "wrong" }, {}],
        ["unreachable", {}, { port: 1 }],
        ["tls_failed", {}, { trusted: false }],
      ];
      for (const [reason, env, options] of cases) {
        const { app, admin } = await mailApp(env, options);
        const response = await admin.post("/api/admin/email/test");
        expect(response.status, reason).toBe(200);
        expect(response.json<SendTestEmailResponse>()).toEqual({
          recipient: ADMIN.email,
          delivery: { status: "failed", reason },
        });
        expect(response.bodyText).not.toContain(SMTP_PASSWORD);
        expect(app.logs.combined.text).toMatch(new RegExp(`"purpose":"test","result":"${reason}"`));
      }
    }, 60_000);
  });

  describe("authorization and abuse limits", () => {
    it("lets only an active Admin trigger any send", async () => {
      const { app, admin } = await mailApp();
      const target = uniqueEmail("authz.target");
      const pending = (await createViaApi(admin, uniqueEmail("authz.pending"))).json<CreateInviteResponse>();

      const member = await joinViaInvite(app, admin, { email: uniqueEmail("plain.member") });
      const second = await joinViaInvite(app, admin, { email: uniqueEmail("second.admin") });
      const secondId = second.response.json<AuthSessionResponse>().user.id;
      const promote = await admin.patch(`/api/admin/members/${secondId}`, { json: { role: "admin" } });
      expect(promote.status).toBe(200);
      expect((await createViaApi(second.client, uniqueEmail("by.second.admin"))).status).toBe(201);

      const before = fixtures.smtp.messages.length;
      const attempts = (client: HttpClient): Array<Promise<HttpResponse>> => [
        createViaApi(client, target),
        client.post(`/api/admin/invites/${pending.invite.id}/resend`),
        client.post("/api/admin/email/test"),
      ];
      const expectNoSend = async (client: HttpClient, status: number): Promise<void> => {
        const responses = await Promise.all(attempts(client));
        expect(responses.map((response) => response.status)).toEqual([status, status, status]);
      };

      await expectNoSend(member.client, 403);
      await expectNoSend(app.client(), 401);

      expect((await admin.patch(`/api/admin/members/${secondId}`, { json: { role: "member" } })).status).toBe(200);
      await expectNoSend(second.client, 403);

      expect((await admin.patch(`/api/admin/members/${secondId}`, { json: { role: "admin" } })).status).toBe(200);
      expect((await admin.patch(`/api/admin/members/${secondId}`, { json: { status: "deactivated" } })).status).toBe(200);
      await expectNoSend(second.client, 401);

      expect(fixtures.smtp.messages.length).toBe(before);
      expect(mailTo(fixtures.smtp, target)).toEqual([]);
    });

    it("rejects a cross-origin send without a message", async () => {
      const { admin } = await mailApp();
      const before = fixtures.smtp.messages.length;
      const email = uniqueEmail("csrf");
      const responses = await Promise.all([
        admin.post("/api/admin/invites", { json: { email }, origin: "https://evil.example.net" }),
        admin.post("/api/admin/email/test", { origin: "https://evil.example.net" }),
        admin.post("/api/admin/invites", { json: { email }, origin: null }),
      ]);
      expect(responses.map((response) => response.status)).toEqual([403, 403, 403]);
      expect(fixtures.smtp.messages.length).toBe(before);
    });

    it("throttles each send path with its own budget, and a throttled attempt sends nothing", async () => {
      const { admin } = await mailApp({
        ADMIN_INVITE_RATE_LIMIT_MAX: "2",
        ADMIN_INVITE_RESEND_RATE_LIMIT_MAX: "2",
        ADMIN_EMAIL_TEST_RATE_LIMIT_MAX: "1",
      });
      const first = (await createViaApi(admin, uniqueEmail("limit.a"))).json<CreateInviteResponse>();
      expect((await createViaApi(admin, uniqueEmail("limit.b"))).status).toBe(201);
      const before = fixtures.smtp.messages.length;
      const blockedEmail = uniqueEmail("limit.blocked");
      const blocked = await createViaApi(admin, blockedEmail);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(mailTo(fixtures.smtp, blockedEmail)).toEqual([]);
      expect(fixtures.smtp.messages.length).toBe(before);

      // Resend has its own budget: the exhausted create budget does not block it, and it runs out on its own.
      const resendOne = await admin.post(`/api/admin/invites/${first.invite.id}/resend`);
      expect(resendOne.status).toBe(201);
      const resendTwo = await admin.post(`/api/admin/invites/${resendOne.json<ResendInviteResponse>().invite.id}/resend`);
      expect(resendTwo.status).toBe(201);
      const afterResends = fixtures.smtp.messages.length;
      const resendThree = await admin.post(`/api/admin/invites/${resendTwo.json<ResendInviteResponse>().invite.id}/resend`);
      expect(resendThree.status).toBe(429);
      expect(fixtures.smtp.messages.length).toBe(afterResends);

      // The test email has its own budget too, and a failed attempt counts.
      expect((await admin.post("/api/admin/email/test")).status).toBe(200);
      const throttledTest = await admin.post("/api/admin/email/test");
      expect(throttledTest.status).toBe(429);
      expect(fixtures.smtp.messages.length).toBe(afterResends + 1);
    });

    it("counts failed sends against the budget, so a dead mail server cannot be hammered", async () => {
      const { admin } = await mailApp({ ADMIN_EMAIL_TEST_RATE_LIMIT_MAX: "2" }, { port: 1 });
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        statuses.push((await admin.post("/api/admin/email/test")).status);
      }
      expect(statuses).toEqual([200, 200, 429]);
    });
  });

  describe("what the SPA learns about email", () => {
    it("exposes one boolean to every signed-in user and nothing else about the mail settings", async () => {
      const { app, admin } = await mailApp();
      const member = await joinViaInvite(app, admin, { email: uniqueEmail("sees.boolean") });
      for (const client of [admin, member.client]) {
        const me = await client.get("/api/auth/me");
        expect(me.json<AuthSessionResponse>().emailEnabled).toBe(true);
        for (const secret of ["localhost", String(fixtures.smtp.starttlsPort), SMTP_USERNAME, SMTP_PASSWORD, "noreply@confab.test", "SMTP"]) {
          expect(me.bodyText).not.toContain(secret);
        }
      }
      expect(member.response.json<AuthSessionResponse>().emailEnabled).toBe(true);
    });
  });

  describe("email off", () => {
    it("behaves as before: the invite is created, no mail is attempted, and the page can tell", async () => {
      const { app, admin } = await launch({});
      const before = fixtures.smtp.messages.length;
      const email = uniqueEmail("off");
      const created = await createViaApi(admin, email);
      expect(created.status).toBe(201);
      const body = created.json<CreateInviteResponse>();
      expect(body.delivery).toEqual({ status: "not_configured" });
      expect(body.invite.status).toBe("pending");
      expect((await admin.get("/api/auth/me")).json<AuthSessionResponse>().emailEnabled).toBe(false);

      const resent = await admin.post(`/api/admin/invites/${body.invite.id}/resend`);
      expect(resent.status).toBe(201);
      expect(resent.json<ResendInviteResponse>().delivery).toEqual({ status: "not_configured" });
      expect((await inspect(app, extractInviteToken(body.inviteUrl))).status).toBe(404);

      const test = await admin.post("/api/admin/email/test");
      expect(test.status).toBe(409);
      expect(test.json<ApiErrorBody>().error.code).toBe("email_not_configured");

      expect(app.logs.combined.text).not.toContain('"event":"mail"');
      expect(fixtures.smtp.messages.length).toBe(before);
    });
  });

  describe("through the production launch", () => {
    it("reads the settings from the real env file and reports an unreachable server as a failed send", async () => {
      // The production launch refuses loopback and private addresses, so the
      // fake server cannot be reached here. What this proves is the path from
      // `--env-file` to the mailer: email is on, a send is attempted, and the
      // blocked connection is a typed failure that leaves the invite usable.
      const { app, admin } = await launch({ env: fixtures.env() });
      expect(app.process.spawnargs.join(" ")).toContain("--env-file=");
      expect((await admin.get("/api/auth/me")).json<AuthSessionResponse>().emailEnabled).toBe(true);
      const before = fixtures.smtp.messages.length;
      const email = uniqueEmail("prod.launch");
      const response = await createViaApi(admin, email);
      expect(response.status).toBe(201);
      const body = response.json<CreateInviteResponse>();
      expect(body.delivery).toEqual({ status: "failed", reason: "unreachable" });
      expect(fixtures.smtp.messages.length).toBe(before);
      expect((await accept(app, extractInviteToken(body.inviteUrl))).status).toBe(201);
      expect(app.logs.combined.text).not.toContain(SMTP_PASSWORD);

      const test = await admin.post("/api/admin/email/test");
      expect(test.json<SendTestEmailResponse>().delivery).toEqual({ status: "failed", reason: "unreachable" });
    });
  });

  it("sends nothing from the helper that creates invites for other suites when email is off", async () => {
    const { admin } = await launch({});
    const invite = await createInvite(admin, uniqueEmail("helper"));
    expect(invite.response.json<CreateInviteResponse>().delivery).toEqual({ status: "not_configured" });
  });
});

function failMissing(): never {
  throw new Error("expected a value");
}
