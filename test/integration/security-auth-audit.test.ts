/**
 * Security audit regression tests for the authentication surface. Tests
 * marked "unsupported configuration" document behavior that the deployment
 * docs rule out rather than a weakness in a supported setup.
 */
import { describe, expect, it } from "vitest";

import {
  acceptInvite,
  completeFirstRunSetup,
  createInvite,
  createPasswordReset,
  extractInviteToken,
  joinViaInvite,
  startApp,
  uniqueEmail,
  uniqueHandle,
  waitForSetupInfo,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type { AuthSessionResponse, CreateInviteResponse } from "../../src/shared/api";

async function withApp<T>(fn: (app: RunningApp) => Promise<T>, options?: StartAppOptions): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

describe("security audit: authentication", () => {
  it("deactivating an Admin revokes the reset and invite links they minted, so they cannot take over another Admin", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app);
      expect(setup.response.status).toBe(201);
      const root = setup.client;
      const rootUser = setup.response.json<AuthSessionResponse>().user;

      // A second Admin who will later be removed (malicious insider or a
      // stolen Admin session).
      const rogue = await joinViaInvite(app, root);
      const rogueId = rogue.response.json<AuthSessionResponse>().user.id;
      expect(
        (await root.patch(`/api/admin/members/${rogueId}`, { json: { role: "admin" } })).status,
      ).toBe(200);

      // While still an Admin, the rogue quietly mints a reset link for the
      // root Admin and an invite for an address they control.
      const reset = await createPasswordReset(rogue.client, rootUser.id);
      const invite = await createInvite(rogue.client, uniqueEmail("backdoor"));

      // Incident response: root deactivates the rogue. Their sessions die.
      expect(
        (await root.patch(`/api/admin/members/${rogueId}`, { json: { status: "deactivated" } }))
          .status,
      ).toBe(200);
      expect((await rogue.client.get("/api/auth/me")).status).toBe(401);

      const attacker = app.client();
      const takeoverPassword = "attacker-chosen-password-1";
      const accepted = await attacker.post("/api/password-resets/accept", {
        json: { token: reset.token, password: takeoverPassword },
      });
      // eslint-disable-next-line no-console
      console.log(`[audit] reset link minted by deactivated Admin -> ${accepted.status}`);
      expect(accepted.status).toBe(404);

      const signIn = await attacker.post("/api/auth/login", {
        json: { email: setup.input.email, password: takeoverPassword },
      });
      // eslint-disable-next-line no-console
      console.log(`[audit] sign-in as root Admin with attacker password -> ${signIn.status}`);
      expect(signIn.status).toBe(401);
      expect((await root.get("/api/auth/me")).status).toBe(200);

      const joined = await acceptInvite(app.client(), invite.token, {
        handle: uniqueHandle("backdoor"),
        displayName: "Backdoor",
        password: "backdoor-password-123",
      });
      // eslint-disable-next-line no-console
      console.log(`[audit] invite minted by deactivated Admin -> ${joined.status}`);
      expect(joined.status).toBe(404);
    });
  });

  it("demoting an Admin revokes the reset and invite links they minted", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app);
      const root = setup.client;
      const rootUser = setup.response.json<AuthSessionResponse>().user;
      const rogue = await joinViaInvite(app, root);
      const rogueId = rogue.response.json<AuthSessionResponse>().user.id;
      expect(
        (await root.patch(`/api/admin/members/${rogueId}`, { json: { role: "admin" } })).status,
      ).toBe(200);
      const reset = await createPasswordReset(rogue.client, rootUser.id);
      const invite = await createInvite(rogue.client, uniqueEmail("demoted"));

      expect(
        (await root.patch(`/api/admin/members/${rogueId}`, { json: { role: "member" } })).status,
      ).toBe(200);

      const accepted = await app.client().post("/api/password-resets/accept", {
        json: { token: reset.token, password: "attacker-chosen-password-1" },
      });
      expect(accepted.status).toBe(404);
      const joined = await acceptInvite(app.client(), invite.token, {
        handle: uniqueHandle("demoted"),
        displayName: "Demoted",
        password: "demoted-password-123",
      });
      expect(joined.status).toBe(404);
      expect((await root.get("/api/auth/me")).status).toBe(200);
    });
  });

  it("unsupported configuration: without TRUST_PROXY_CLIENT_IP every client shares the 'direct' bucket, so one anonymous client locks everyone out of sign-in", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app);
      expect(setup.response.status).toBe(201);

      // 50 failed sign-ins (default signInIp limit) against made-up emails.
      const attacker = app.client();
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const response = await attacker.post("/api/auth/login", {
          json: { email: `nobody-${attempt}@example.test`, password: "wrong-password-xx" },
        });
        expect(response.status).toBe(401);
      }

      // A different, legitimate client with the correct password is refused.
      const victim = await app.client().post("/api/auth/login", {
        json: { email: setup.input.email, password: setup.input.password },
      });
      // eslint-disable-next-line no-console
      console.log(`[audit] legit sign-in after 50 anonymous failures (no proxy trust) -> ${victim.status}`);
      expect(victim.status).toBe(429);
    });
  });

  it("warns at startup when production runs without TRUST_PROXY_CLIENT_IP=true", async () => {
    const production = { ENVIRONMENT: "production", APP_URL: "https://chat.example.test" };
    const warnings = (app: RunningApp): string[] =>
      app.logs.stdout.lines.filter((line) => line.includes('"event":"config"'));

    await withApp(
      async (app) => {
        await waitForSetupInfo(app);
        const lines = warnings(app);
        // eslint-disable-next-line no-console
        console.log(`[audit] production without TRUST_PROXY_CLIENT_IP -> ${lines.join(" | ")}`);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('"level":"warn"');
        expect(lines[0]).toContain("TRUST_PROXY_CLIENT_IP");
      },
      { env: production },
    );
    await withApp(
      async (app) => {
        await waitForSetupInfo(app);
        expect(warnings(app)).toHaveLength(0);
      },
      { env: { ...production, TRUST_PROXY_CLIENT_IP: "true" } },
    );
  });

  it("unsupported configuration: with TRUST_PROXY_CLIENT_IP=true and workerd reachable directly, a spoofed X-Confab-Client-Ip resets per-IP throttles on every request", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app);
        expect(setup.response.status).toBe(201);

        // Without rotation the targeted (ip, email) bucket stops guessing at 10.
        const fixed = app.client({ defaultHeaders: { "x-confab-client-ip": "198.51.100.7" } });
        const statuses: number[] = [];
        for (let attempt = 0; attempt < 11; attempt += 1) {
          statuses.push(
            (
              await fixed.post("/api/auth/login", {
                json: { email: setup.input.email, password: `wrong-${attempt}-password` },
              })
            ).status,
          );
        }
        expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
        expect(statuses[10]).toBe(429);

        // Rotating the header gives each guess a fresh (ip, email) and ip bucket.
        let rotatedAllowed = 0;
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const client = app.client({
            defaultHeaders: { "x-confab-client-ip": `203.0.113.${attempt + 1}` },
          });
          const response = await client.post("/api/auth/login", {
            json: { email: setup.input.email, password: `rotated-${attempt}-password` },
          });
          if (response.status === 401) {
            rotatedAllowed += 1;
          }
        }
        // eslint-disable-next-line no-console
        console.log(`[audit] spoofed-IP guesses accepted for checking: ${rotatedAllowed}/40`);
        expect(rotatedAllowed).toBe(40);

        // 10 + 40 + 50 = 100 checked guesses. The only remaining cap is the
        // global per-email breaker (100 per 15 min by default). Reaching it
        // locks the real owner out from any IP.
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const client = app.client({
            defaultHeaders: { "x-confab-client-ip": `192.0.2.${attempt + 1}` },
          });
          expect(
            (
              await client.post("/api/auth/login", {
                json: { email: setup.input.email, password: `filler-${attempt}-password` },
              })
            ).status,
          ).toBe(401);
        }
        const owner = app.client({ defaultHeaders: { "x-confab-client-ip": "100.64.0.1" } });
        const locked = await owner.post("/api/auth/login", {
          json: { email: setup.input.email, password: setup.input.password },
        });
        // eslint-disable-next-line no-console
        console.log(`[audit] owner sign-in with correct password after 100 failures -> ${locked.status}`);
        expect(locked.status).toBe(429);
      },
      { env: { TRUST_PROXY_CLIENT_IP: "true" } },
    );
  }, 120_000);

  it("a Member's own password change revokes an Admin-issued reset link for them", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app);
      const member = await joinViaInvite(app, setup.client);
      const memberId = member.response.json<AuthSessionResponse>().user.id;
      const reset = await createPasswordReset(setup.client, memberId);

      const changed = await member.client.post("/api/auth/me/password", {
        json: { currentPassword: member.password, newPassword: "member-chose-a-new-one" },
      });
      expect(changed.status).toBe(200);

      const accepted = await app.client().post("/api/password-resets/accept", {
        json: { token: reset.token, password: "whoever-holds-the-link" },
      });
      // eslint-disable-next-line no-console
      console.log(`[audit] stale reset link after self password change -> ${accepted.status}`);
      expect(accepted.status).toBe(404);
    });
  });

  it("sound: Admin invites cannot carry a role, and invite/reset bodies cannot override email or role", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app);
      const email = uniqueEmail("plain");
      const invite = await createInvite(setup.client, email);
      const emailOverride = await acceptInvite(app.client(), invite.token, {
        handle: uniqueHandle("plain"),
        displayName: "Plain",
        password: "plain-member-password",
        extraFields: { email: "other@example.test" },
      });
      expect(emailOverride.status).toBe(422);

      const joined = await acceptInvite(app.client(), invite.token, {
        handle: uniqueHandle("plain"),
        displayName: "Plain",
        password: "plain-member-password",
        extraFields: { role: "admin", status: "active", userId: "usr_x" },
      });
      expect(joined.status).toBe(201);
      const body = joined.json<AuthSessionResponse>();
      expect(body.membership.role).toBe("member");
      expect(body.user.email).toBe(email);

      const withRole = await setup.client.post("/api/admin/invites", {
        json: { email: uniqueEmail("role"), role: "admin" },
      });
      expect(withRole.status).toBe(201);
      const invited = await acceptInvite(app.client(), extractInviteToken(withRole.json<CreateInviteResponse>().inviteUrl), {
        handle: uniqueHandle("role"),
        displayName: "Role",
        password: "plain-member-password",
      });
      expect(invited.json<AuthSessionResponse>().membership.role).toBe("member");
    });
  });
});
