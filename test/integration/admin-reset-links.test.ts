import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  acceptPasswordReset,
  completeFirstRunSetup,
  connectRealtime,
  createPasswordReset,
  extractResetToken,
  inspectPasswordReset,
  joinViaInvite,
  realtimeEventsOfType,
  sendDirectMessage,
  sendMessage,
  startApp,
  uniqueEmail,
  uniquePassword,
  waitForRealtimeEvent,
  type AppWebSocket,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { startMailFixtures, type MailFixtures } from "../harness/mail-fixtures";
import { linkInMail, mailTo } from "../harness/received-mail";
import type {
  AdminMemberListResponse,
  AdminResetNoticeResponse,
  ApiErrorBody,
  AuthSessionResponse,
  CreatePasswordResetResponse,
  UpdateMemberResponse,
} from "../../src/shared/api";

/** Who sees a password reset link that an Admin starts, and who can stop it (rule S3, ADR-0013). */

const ADMIN = {
  workspaceName: "Reset Links",
  email: "ada-links@example.test",
  handle: "ada-links",
  displayName: "Ada Admin",
  password: "correct-horse-battery",
} as const;

const NOTICE_PATH = "/api/auth/me/admin-reset";
const RAW_TOKEN = /rst_[A-Za-z0-9_-]{43}/;

interface Person {
  readonly client: HttpClient;
  readonly id: string;
  readonly email: string;
  readonly password: string;
}

interface Stack {
  readonly app: RunningApp;
  readonly admin: Person;
  readonly join: (label: string) => Promise<Person>;
}

const startReset = (admin: HttpClient, userId: string): Promise<HttpResponse> =>
  admin.post(`/api/admin/members/${userId}/password-resets`);
const cancelAsAdmin = (admin: HttpClient, userId: string, resetId: string): Promise<HttpResponse> =>
  admin.delete(`/api/admin/members/${userId}/password-resets/${resetId}`);
const cancelAsMember = (member: HttpClient, resetId: string): Promise<HttpResponse> =>
  member.delete(`${NOTICE_PATH}/${resetId}`);
const noticeOf = async (client: HttpClient): Promise<AdminResetNoticeResponse["reset"]> =>
  (await client.get(NOTICE_PATH)).json<AdminResetNoticeResponse>().reset;
const errorCode = (response: HttpResponse): string => response.json<ApiErrorBody>().error.code;

describe("password reset links that an Admin starts", () => {
  const apps: RunningApp[] = [];
  let fixtures: MailFixtures;

  beforeAll(async () => {
    fixtures = await startMailFixtures();
  }, 60_000);

  afterAll(async () => {
    await Promise.all(apps.map((app) => app.stop()));
    await fixtures?.stop();
  });

  async function launch(options: StartAppOptions = {}): Promise<Stack> {
    const app = await startApp({ ...options, env: { ADMIN_MEMBER_RATE_LIMIT_MAX: "100", ...options.env } });
    apps.push(app);
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    const join = async (label: string): Promise<Person> => {
      const joined = await joinViaInvite(app, setup.client, { email: uniqueEmail(label) });
      return {
        client: joined.client,
        id: joined.response.json<AuthSessionResponse>().user.id,
        email: joined.email,
        password: joined.password,
      };
    };
    const admin = {
      client: setup.client,
      id: setup.response.json<AuthSessionResponse>().user.id,
      email: ADMIN.email,
      password: ADMIN.password,
    };
    return { app, admin, join };
  }

  const launchWithMail = (port?: number): Promise<Stack> =>
    launch({ env: fixtures.env(port), mail: { trustedCaPem: fixtures.pki.caPem } });

  const resetMails = (email: string) =>
    mailTo(fixtures.smtp, email).filter((mail) => mail.subject.startsWith("Reset your password"));

  describe("with email on", () => {
    it("gives an Admin no way into a Member's DM", async () => {
      const { app, admin, join } = await launchWithMail();
      const alice = await join("alice.dm");
      const bob = await join("bob.dm");
      const dm = await sendDirectMessage(alice.client, bob.id, { body: "ocelot, for Bob only" });

      const started = await startReset(admin.client, alice.id);
      expect(started.status).toBe(201);
      const everythingTheAdminCanRead = [
        started,
        await admin.client.get("/api/admin/members"),
        await admin.client.get(NOTICE_PATH),
        await admin.client.get(`/api/conversations/${dm.conversation.id}/messages`),
      ];
      for (const response of everythingTheAdminCanRead) {
        expect(response.bodyText + JSON.stringify([...response.headers])).not.toMatch(RAW_TOKEN);
        expect(response.bodyText).not.toContain("ocelot");
      }
      expect(everythingTheAdminCanRead.at(-1)?.status).toBe(404);

      // What the Admin does hold, the reset's id, opens nothing.
      const { id } = started.json<CreatePasswordResetResponse>().reset;
      expect((await acceptPasswordReset(admin.client, `rst_${id}`, uniquePassword("taken"))).status).toBe(404);
      const signIn = await app.client().post("/api/auth/login", { json: { email: alice.email, password: alice.password } });
      expect(signIn.status).toBe(200);

      // The one copy of the link is in Alice's mailbox, and works for her.
      const mails = resetMails(alice.email);
      expect(mails).toHaveLength(1);
      expect(mailTo(fixtures.smtp, admin.email)).toEqual([]);
      const mail = mails[0]!;
      expect(mail.envelopeTo).toEqual([`<${alice.email}>`]);
      expect(mail.text).toContain("Ada Admin");
      expect(mail.text).toContain("expires in 7 days");
      const token = extractResetToken(linkInMail(mail));
      expect((await acceptPasswordReset(app.client(), token, uniquePassword("alice-new"))).status).toBe(200);
    });

    it("says that the mail was sent", async () => {
      const { admin, join } = await launchWithMail();
      const alice = await join("alice.sent");
      const body = (await startReset(admin.client, alice.id)).json<CreatePasswordResetResponse>();
      expect(body).toMatchObject({ resetUrl: null, delivery: { status: "sent" }, reset: { status: "pending" } });
    });

    it("keeps the link from the Admin when the send fails, and lets them try again", async () => {
      const { app, admin, join } = await launchWithMail(1);
      const alice = await join("alice.failed");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const failed = await startReset(admin.client, alice.id);
        expect(failed.status).toBe(201);
        expect(failed.bodyText).not.toMatch(RAW_TOKEN);
        expect(failed.json<CreatePasswordResetResponse>()).toMatchObject({
          resetUrl: null,
          delivery: { status: "failed", reason: "unreachable" },
        });
      }
      expect(app.logs.combined.text).not.toMatch(RAW_TOKEN);
    });
  });

  describe("with email off", () => {
    it("warns the Member on every device, at once and after a reload, and nobody else", async () => {
      const { app, admin, join } = await launch();
      const alice = await join("alice.warned");
      const bob = await join("bob.bystander");
      const phone = app.client();
      expect((await phone.post("/api/auth/login", { json: { email: alice.email, password: alice.password } })).status).toBe(200);
      expect(await noticeOf(alice.client)).toBeNull();

      const sockets: AppWebSocket[] = [];
      try {
        const [laptopTab, phoneTab, bobTab, adminTab] = [
          await connectRealtime(app, alice.client),
          await connectRealtime(app, phone),
          await connectRealtime(app, bob.client),
          await connectRealtime(app, admin.client),
        ];
        sockets.push(laptopTab, phoneTab, bobTab, adminTab);

        const issued = await createPasswordReset(admin.client, alice.id);
        const { reset, delivery } = issued.response.json<CreatePasswordResetResponse>();
        expect(delivery).toEqual({ status: "not_configured" });
        const notice = {
          id: reset.id,
          createdBy: { id: admin.id, handle: ADMIN.handle, displayName: ADMIN.displayName },
          createdAt: reset.createdAt,
          expiresAt: reset.expiresAt,
        };
        for (const tab of [laptopTab, phoneTab]) {
          expect((await waitForRealtimeEvent(tab, "admin-reset.updated")).payload).toEqual({ reset: notice });
        }
        expect(await noticeOf(alice.client)).toEqual(notice);
        expect(await noticeOf(phone)).toEqual(notice);
        // What a device shows after a reload.
        expect((await phone.get("/api/auth/me")).json<AuthSessionResponse>().adminReset).toEqual(notice);
        expect((await bob.client.get("/api/auth/me")).json<AuthSessionResponse>().adminReset).toBeNull();
        expect((await phone.get(NOTICE_PATH)).bodyText).not.toMatch(RAW_TOKEN);

        // A later event reaches everyone, so an earlier one meant for them would have too.
        const general = (await admin.client.get("/api/auth/me")).json<AuthSessionResponse>().generalChannel.id;
        const marker = await sendMessage(admin.client, general, { body: "marker" });
        for (const tab of [bobTab, adminTab]) {
          await waitForRealtimeEvent(tab, "message.created", (event) => event.payload.message.id === marker.message.id);
          expect(realtimeEventsOfType(tab, "admin-reset.updated")).toEqual([]);
        }
        expect(await noticeOf(bob.client)).toBeNull();
        expect(await noticeOf(admin.client)).toBeNull();
        expect((await app.client().get(NOTICE_PATH)).status).toBe(401);
      } finally {
        sockets.forEach((socket) => socket.close());
      }
    });

    it("lets the Member cancel the link from any device, and only their own", async () => {
      const { app, admin, join } = await launch();
      const alice = await join("alice.cancels");
      const bob = await join("bob.other");
      const issued = await createPasswordReset(admin.client, alice.id);
      const resetId = issued.response.json<CreatePasswordResetResponse>().reset.id;

      const byBob = await cancelAsMember(bob.client, resetId);
      const unknown = await cancelAsMember(bob.client, "pwr_unknown");
      expect([byBob.status, byBob.bodyText]).toEqual([404, unknown.bodyText]);
      expect((await inspectPasswordReset(app.client(), issued.token)).status).toBe(200);

      const tab = await connectRealtime(app, alice.client);
      try {
        expect((await cancelAsMember(alice.client, resetId)).status).toBe(200);
        expect((await waitForRealtimeEvent(tab, "admin-reset.updated")).payload).toEqual({ reset: null });
      } finally {
        tab.close();
      }
      expect(await noticeOf(alice.client)).toBeNull();
      expect((await acceptPasswordReset(app.client(), issued.token, uniquePassword("late"))).status).toBe(404);
      expect((await cancelAsMember(alice.client, resetId)).status).toBe(404);
      expect((await alice.client.get("/api/auth/me")).status).toBe(200);
    });

    it("lets an Admin cancel a pending link, and nobody else through that route", async () => {
      const { app, admin, join } = await launch();
      const alice = await join("alice.admin.cancels");
      const bob = await join("bob.admin.cancels");
      const issued = await createPasswordReset(admin.client, alice.id);
      const resetId = issued.response.json<CreatePasswordResetResponse>().reset.id;

      expect((await cancelAsAdmin(alice.client, alice.id, resetId)).status).toBe(403);
      const wrongMember = await cancelAsAdmin(admin.client, bob.id, resetId);
      expect([wrongMember.status, errorCode(wrongMember)]).toEqual([404, "password_reset_not_found"]);

      const tab = await connectRealtime(app, alice.client);
      try {
        const cancelled = await cancelAsAdmin(admin.client, alice.id, resetId);
        expect(cancelled.status).toBe(200);
        expect(cancelled.json<UpdateMemberResponse>().member).toMatchObject({
          id: alice.id,
          passwordReset: { id: resetId, status: "revoked" },
        });
        expect((await waitForRealtimeEvent(tab, "admin-reset.updated")).payload).toEqual({ reset: null });
      } finally {
        tab.close();
      }
      expect((await inspectPasswordReset(app.client(), issued.token)).status).toBe(404);
      const again = await cancelAsAdmin(admin.client, alice.id, resetId);
      expect([again.status, errorCode(again)]).toEqual([409, "password_reset_not_pending"]);
    });

    it("ends the warning when the Admin who made the link stops being an Admin, and when it is used", async () => {
      const { app, admin, join } = await launch();
      const alice = await join("alice.demotion");
      const second = await join("second.admin");
      const setRole = (role: string): Promise<HttpResponse> =>
        admin.client.patch(`/api/admin/members/${second.id}`, { json: { role } });
      expect((await setRole("admin")).status).toBe(200);
      await createPasswordReset(second.client, alice.id);
      const tab = await connectRealtime(app, alice.client);
      try {
        expect((await setRole("member")).status).toBe(200);
        expect((await waitForRealtimeEvent(tab, "admin-reset.updated")).payload).toEqual({ reset: null });
      } finally {
        tab.close();
      }
      expect(await noticeOf(alice.client)).toBeNull();

      const issued = await createPasswordReset(admin.client, alice.id);
      const password = uniquePassword("alice-used");
      expect((await acceptPasswordReset(app.client(), issued.token, password)).status).toBe(200);
      const signedIn = app.client();
      expect((await signedIn.post("/api/auth/login", { json: { email: alice.email, password } })).status).toBe(200);
      expect(await noticeOf(signedIn)).toBeNull();
    });

    it("lets a Member cancel who has used up their profile changes", async () => {
      const { admin, join } = await launch({ env: { PROFILE_UPDATE_RATE_LIMIT_MAX: "1" } });
      const alice = await join("alice.renamed");
      await startReset(admin.client, alice.id);
      const rename = () => alice.client.patch("/api/auth/me", { json: { displayName: "Alice" } });
      expect((await rename()).status).toBe(200);
      expect((await rename()).status).toBe(429);
      const pending = await noticeOf(alice.client);
      expect((await cancelAsMember(alice.client, pending!.id)).status).toBe(200);
      expect(await noticeOf(alice.client)).toBeNull();
    });

    it("limits how often a Member and an Admin can cancel", async () => {
      const { app, admin, join } = await launch({
        env: { ADMIN_RESET_CANCEL_RATE_LIMIT_MAX: "1", ADMIN_MEMBER_RATE_LIMIT_MAX: "1" },
      });
      const alice = await join("alice.limited");
      expect((await cancelAsMember(alice.client, "pwr_unknown")).status).toBe(404);
      expect((await cancelAsMember(alice.client, "pwr_unknown")).status).toBe(429);
      expect((await cancelAsAdmin(admin.client, alice.id, "pwr_unknown")).status).toBe(404);
      expect((await cancelAsAdmin(admin.client, alice.id, "pwr_unknown")).status).toBe(429);
      expect(app.logs.combined.text).not.toMatch(RAW_TOKEN);
    });
  });
});
