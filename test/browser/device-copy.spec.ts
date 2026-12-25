import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  joinViaInvite,
  sendMessage,
  uniquePassword,
  type HttpClient,
} from "../harness";
import { createAuthenticator, type Authenticator } from "../harness/authenticator";
import type { AuthSessionResponse } from "../../src/shared/api";
import { withGateway, type Gateway } from "./gateway";
import { openPhoneHome, signInThroughUi, signOutThroughUi, waitForRealtimeConnected } from "./support";

/**
 * The Device copy: rule S13 of docs/security-model.md. These tests read the browser's
 * storage, because what is not on screen may still be on the device. They run in
 * Chromium and in Safari's engine, whose storage behaves differently.
 */

test.use({ serviceWorkers: "allow" });
// Every test starts its own app. One after another they are by far the longest file.
test.describe.configure({ timeout: 60_000, mode: "parallel" });

const ADA = {
  workspaceName: "Device copy",
  email: "ada-copy@example.test",
  handle: "ada-copy",
  displayName: "Ada Copy",
  password: uniquePassword("ada-copy"),
} as const;
const DAY_MS = 24 * 60 * 60 * 1000;

interface StoredCopy {
  /** Everything in the store of that name, by key. */
  state: Record<string, { userId: string | null; signOutPending: boolean; lastAnswerAt: number }>;
  shell: Record<string, unknown>;
  conversations: Record<string, { messages: { body: string }[]; refreshedAt: number }>;
  drafts: Record<string, { body: string }>;
}

/** Everything that Confab stored on the device, read past the app. */
function readStored(page: Page): Promise<StoredCopy> {
  return page.evaluate(async () => {
    const answer = <T>(request: IDBRequest<T>): Promise<T> =>
      new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const result: Record<string, Record<string, unknown>> = {
      state: {},
      shell: {},
      conversations: {},
      drafts: {},
    };
    const database = await answer(indexedDB.open("confab-device-copy"));
    for (const name of [...database.objectStoreNames]) {
      const store = database.transaction(name).objectStore(name);
      const [keys, values] = await Promise.all([answer(store.getAllKeys()), answer(store.getAll())]);
      result[name] = Object.fromEntries(keys.map((key, index) => [String(key), values[index]]));
    }
    database.close();
    return result as unknown as StoredCopy;
  }) as Promise<StoredCopy>;
}

/** Changes the stored values from a page of the same origin that doesn't run Confab. */
async function changeStored(
  page: Page,
  gateway: Gateway,
  change: { store: string; ageMs?: number; garbage?: boolean; only?: string },
): Promise<void> {
  await page.goto(gateway.app.url("/api/health"));
  await page.evaluate(async ({ store: name, ageMs, garbage, only }) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("confab-device-copy");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(name, "readwrite");
      const store = transaction.objectStore(name);
      const cursors = store.openCursor();
      cursors.onsuccess = () => {
        const cursor = cursors.result;
        if (cursor === null) {
          return;
        }
        if (only === undefined || cursor.key === only) {
          const age = (value: any): any => {
            for (const key of ["lastAnswerAt", "refreshedAt"]) {
              if (typeof value[key] === "number") {
                value[key] -= ageMs!;
              }
            }
            return value;
          };
          cursor.update(garbage === true ? { broken: true } : age(cursor.value));
        }
        cursor.continue();
      };
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    database.close();
  }, change);
}

async function expectNothingStored(page: Page): Promise<void> {
  const stored = await readStored(page);
  expect(stored.conversations).toEqual({});
  expect(stored.shell).toEqual({});
  expect(stored.drafts).toEqual({});
  expect(Object.values(stored.state).map(({ userId }) => userId)).toEqual(
    Object.values(stored.state).map(() => null),
  );
}

/** Waits until a Message is on the device, which is what a reopening shows. */
async function expectStored(page: Page, text: string): Promise<void> {
  await expect.poll(async () => JSON.stringify(await readStored(page))).toContain(text);
}

/** Longer than a save waits, so that one that must not happen would have. */
async function passSaves(page: Page): Promise<void> {
  await page.waitForTimeout(1_200);
}

interface Team {
  gateway: Gateway;
  admin: HttpClient;
  generalId: string;
  bob: { client: HttpClient; email: string; password: string; userId: string };
  /** A private Channel of Ada and Bob. */
  plansId: string;
}

async function withTeam(fn: (team: Team) => Promise<void>): Promise<void> {
  await withGateway(async (gateway) => {
    const { client: admin, response } = await completeFirstRunSetup(gateway.app, ADA);
    const generalId = response.json<AuthSessionResponse>().generalChannel.id;
    const bob = await joinViaInvite(gateway.app, admin, { handle: "bob-copy", displayName: "Bob Copy" });
    const bobId = bob.response.json<AuthSessionResponse>().user.id;
    const { channel } = await createChannel(admin, { slug: "plans", visibility: "private" });
    await admin.post(`/api/channels/${channel.id}/members`, { json: { userId: bobId } });
    await sendMessage(admin, generalId, { body: "hello everyone" });
    await sendMessage(admin, channel.id, { body: "the secret plan" });
    await fn({
      gateway,
      admin,
      generalId,
      bob: { client: bob.client, email: bob.email, password: bob.password, userId: bobId },
      plansId: channel.id,
    });
  });
}

/** Opens both Conversations as Ada, and waits until both are on the device. */
async function openBoth(page: Page, { gateway }: Team, newest = "hello everyone"): Promise<void> {
  await signInThroughUi(page, gateway.app, ADA.email, ADA.password);
  await expect(page.getByText(newest)).toBeVisible();
  await openPhoneHome(page);
  await page.getByRole("link", { name: "#plans" }).click();
  await expect(page.getByText("the secret plan")).toBeVisible();
  await waitForRealtimeConnected(page);
  await expectStored(page, newest);
  await expectStored(page, "the secret plan");
  await expect.poll(async () => Object.keys((await readStored(page)).shell)).toEqual(["shell"]);
}

const composer = (page: Page) => page.getByRole("combobox", { name: "Message text" });
const inTimeline = (page: Page, text: string) =>
  page.locator(".message-list").getByText(text, { exact: true });

test("shows the copy before the server answers, then updates it in place", async ({ page }) => {
  await withTeam(async (team) => {
    const { gateway, admin, generalId, bob } = team;
    const sent: string[] = [];
    for (let index = 1; index <= 60; index += 1) {
      sent.push((await sendMessage(bob.client, generalId, { body: `update ${index}` })).message.id);
    }
    await openBoth(page, team, "update 60");
    await page.goto(gateway.app.url("/"));
    await expect(inTimeline(page, "update 60")).toBeVisible();
    await waitForRealtimeConnected(page);
    await expectStored(page, "update 60");
    await passSaves(page);

    await page.goto("about:blank");
    // Above and below what will be on screen.
    await deleteMessage(admin, sent[19]!);
    await admin.patch(`/api/messages/${sent[21]!}`, { json: { body: "changed" } });
    await sendMessage(bob.client, generalId, { body: "sent while Ada was away" });
    const answer = gateway.hold("/api/opening");
    gateway.requests.length = 0;
    await page.goto(gateway.app.url("/"));

    // Straight from the device, with the sidebar.
    await expect(inTimeline(page, "update 60")).toBeInViewport();
    await expect(page.getByTestId("not-connected")).toHaveCount(0);
    expect(gateway.requests.filter((request) => /(api|ws)/.test(request))).toEqual(["GET /api/opening"]);

    // Ada scrolls up and types before the answer.
    const place = inTimeline(page, "update 40");
    await place.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await composer(page).fill("half a thou");
    await composer(page).focus();
    await expect(place).toBeInViewport();
    const top = (await place.boundingBox())!.y;
    answer();
    await waitForRealtimeConnected(page);
    await expect(inTimeline(page, "sent while Ada was away")).toBeAttached();
    await expect(inTimeline(page, "update 20")).toHaveCount(0);
    expect(Math.abs((await place.boundingBox())!.y - top)).toBeLessThan(2);
    await expect(composer(page)).toHaveValue("half a thou");
    await expect(composer(page)).toBeFocused();
    await page.keyboard.type("ght");
    await expect(composer(page)).toHaveValue("half a thought");

    // What was typed before the answer is kept, and what was deleted is let go of.
    await expectStored(page, "sent while Ada was away");
    await expectStored(page, "half a thought");
    const stored = JSON.stringify(await readStored(page));
    expect(stored).not.toContain('"update 20"');
  });
});

test("keeps a Draft for each composer, until it is sent or emptied", async ({ page }) => {
  await withTeam(async (team) => {
    const { gateway, plansId } = team;
    const pencil = (id: string) =>
      page.locator(`[data-conversation-id="${id}"]`).getByRole("img", { name: "Draft" });
    const openPlans = async (): Promise<void> => {
      await openPhoneHome(page);
      await page.getByRole("link", { name: "#plans" }).click();
      await expect(page.getByText("the secret plan")).toBeVisible();
    };
    const openGeneral = async (): Promise<void> => {
      await openPhoneHome(page);
      await page.getByRole("link", { name: "#general" }).click();
      await expect(inTimeline(page, "hello everyone")).toBeVisible();
    };
    await openBoth(page, team);
    await composer(page).fill("a plan of mine");
    await openGeneral();
    await expect(composer(page)).toHaveValue("");
    await openPhoneHome(page);
    await expect(pencil(plansId)).toBeVisible();

    // In a Thread, and again after a reload.
    await openPlans();
    await expect(composer(page)).toHaveValue("a plan of mine");
    const message = page.locator("[data-message-id]").filter({ hasText: "the secret plan" });
    const rootId = await message.getAttribute("data-message-id");
    const threadUrl = gateway.app.url(`/channels/plans?thread=${rootId}`);
    await page.goto(threadUrl);
    const reply = page.getByRole("combobox", { name: "Reply text" });
    await reply.fill("a reply of mine");
    await expectStored(page, "a reply of mine");
    await page.goto(threadUrl);
    await expect(reply).toHaveValue("a reply of mine");
    await page.goto(gateway.app.url("/channels/plans"));
    await expect(composer(page)).toHaveValue("a plan of mine");
    await waitForRealtimeConnected(page);

    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(inTimeline(page, "a plan of mine")).toBeVisible();
    await expect(composer(page)).toHaveValue("");
    await expect
      .poll(async () => Object.values((await readStored(page)).drafts).map(({ body }) => body))
      .toEqual(["a reply of mine"]);
    await openGeneral();
    await openPhoneHome(page);
    await expect(pencil(plansId)).toHaveCount(0);
    await page.goto(threadUrl);
    await reply.fill("");
    await expect.poll(async () => (await readStored(page)).drafts).toEqual({});
  });
});

test("a Draft that was sent is gone in every tab, and stays gone", async ({ page, context }) => {
  await withTeam(async (team) => {
    const { gateway } = team;
    await openBoth(page, team);
    await composer(page).fill("sent once");
    await expectStored(page, "sent once");
    // Another tab starts with it.
    const other = await context.newPage();
    await other.goto(gateway.app.url("/channels/plans"));
    await expect(composer(other)).toHaveValue("sent once");
    await waitForRealtimeConnected(other);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(inTimeline(other, "sent once")).toBeVisible();
    await expect(composer(other)).toHaveValue("");
    await composer(page).fill("written later");
    await expect(composer(other)).toHaveValue("written later");

    // A page that the Member may not visit takes the shell off the screen for a moment.
    await other.evaluate(() => {
      history.pushState(null, "", "/signin");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(other).toHaveURL(gateway.app.url("/"));
    await openPhoneHome(other);
    await other.getByRole("link", { name: "#plans" }).click();
    await expect(composer(other)).toHaveValue("written later");
  });
});

test("keeps the newest 50 Messages of the 30 Conversations opened last, and nothing else", async ({ page }) => {
  test.setTimeout(120_000);
  await withTeam(async (team) => {
    const { gateway, admin, generalId } = team;
    for (let index = 1; index <= 55; index += 1) {
      await sendMessage(admin, generalId, { body: `update ${index}` });
    }
    const ids: string[] = [];
    const adaId = (await admin.get("/api/auth/me")).json<AuthSessionResponse>().user.id;
    // One Member may create ten in a row.
    for (let index = 1, creator = admin; index <= 30; index += 1) {
      if (index % 10 === 1) {
        creator = (await joinViaInvite(gateway.app, admin)).client;
      }
      const { channel } = await createChannel(creator, { slug: `c${index}`, visibility: "public" });
      await creator.post(`/api/channels/${channel.id}/members`, { json: { userId: adaId } });
      ids.push(channel.id);
    }
    await signInThroughUi(page, gateway.app, ADA.email, ADA.password);
    await expectStored(page, "update 55");
    const general = (await readStored(page)).conversations[generalId]!;
    expect(general.messages.map(({ body }) => body)).toEqual(
      Array.from({ length: 50 }, (_, index) => `update ${index + 6}`),
    );
    for (let index = 1; index <= 30; index += 1) {
      await openPhoneHome(page);
      await page.getByRole("link", { name: `#c${index}`, exact: true }).click();
      await expect(page.getByRole("heading", { level: 2, name: `#c${index}`, exact: true })).toBeVisible();
      await expect(page.getByText("No messages yet")).toBeVisible();
    }
    // #general was opened first, so it had to make room.
    await expect
      .poll(async () => Object.keys((await readStored(page)).conversations).sort())
      .toEqual([...ids].sort());
    const stored = JSON.stringify(await readStored(page));
    for (const secret of [ADA.password, "token", "password"]) {
      expect(stored.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });
});

test("signing out wipes the copy, and no other tab writes it back", async ({ page, context }) => {
  await withTeam(async (team) => {
    await openBoth(page, team);
    const told = await context.newPage();
    await told.goto(team.gateway.app.url("/"));
    await waitForRealtimeConnected(told);
    // This one hears nothing from the other tabs.
    const alone = await context.newPage();
    await alone.addInitScript(() => {
      delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    });
    // Nor from the server that the session ended, while a late event still reaches it.
    let cutOff = false;
    let sendLate = (): void => undefined;
    await alone.routeWebSocket(/\/ws(\?|$)/, (connection) => {
      const server = connection.connectToServer();
      server.onClose(() => undefined);
      server.onMessage((message) => {
        if (cutOff) {
          return;
        }
        connection.send(message);
        if (String(message).includes("just before")) {
          const event = JSON.parse(String(message)) as {
            payload: { sequence: number; message: { id: string; body: string; sequence: number } };
          };
          event.payload.message.id += "x";
          event.payload.sequence += 1;
          event.payload.message.sequence += 1;
          event.payload.message.body = "written back";
          sendLate = () => connection.send(JSON.stringify(event));
        }
      });
    });
    await alone.goto(team.gateway.app.url("/channels/plans"));
    await waitForRealtimeConnected(alone);
    await composer(alone).fill("a thought of mine");
    await expectStored(page, "a thought of mine");
    await composer(alone).fill("a thought that waits to be saved");

    // Both have something that waits to be saved, from just before.
    await sendMessage(team.bob.client, team.plansId, { body: "just before" });
    await expect(alone.getByText("just before")).toBeVisible();
    cutOff = true;
    await alone.route("**/api/**", () => undefined);
    await signOutThroughUi(page);
    await expect(page).toHaveURL(team.gateway.app.url("/signin"));
    await expectNothingStored(page);
    await expect(told).toHaveURL(team.gateway.app.url("/signin"));
    await passSaves(page);
    await expectNothingStored(page);
    sendLate();
    await expect(alone.getByText("written back")).toBeVisible();
    await composer(alone).fill("a thought written back");
    await passSaves(page);
    await expectNothingStored(page);
  });
});

test("signing out without a connection wipes the copy at once, and ends the session later", async ({ page, context }) => {
  await withTeam(async (team) => {
    const { gateway } = team;
    await openBoth(page, team);
    gateway.state = "down";
    gateway.disconnect();
    await signOutThroughUi(page);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(page.getByText("You are signed out on this device.")).toBeVisible();
    await expectNothingStored(page);

    // Opened again before the server was told: still signed out.
    const { cookies } = await context.storageState();
    expect(cookies.length).toBeGreaterThan(0);
    await page.goto(gateway.app.url("/")).catch(() => undefined);
    await expect(page.getByText("the secret plan")).toHaveCount(0);

    gateway.state = "up";
    await page.goto(gateway.app.url("/"));
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const session = await gateway.app.client().get("/api/auth/me", { headers: { cookie } });
    expect(session.status).toBe(401);
    await expectNothingStored(page);
    // Signing in works as always, and is not ended by the earlier sign-out.
    await signInThroughUi(page, gateway.app, ADA.email, ADA.password);
    await waitForRealtimeConnected(page);
    await page.reload();
    await expect(page.getByText("hello everyone")).toBeVisible();
  });
});

test("a sign-in after a sign-out without a connection is not ended by another tab", async ({ page, context }) => {
  await withTeam(async (team) => {
    const { gateway } = team;
    await openBoth(page, team);
    const other = await context.newPage();
    await other.goto(gateway.app.url("/"));
    await waitForRealtimeConnected(other);
    gateway.state = "down";
    gateway.disconnect();
    await signOutThroughUi(page);
    for (const tab of [page, other]) {
      await expect(tab.getByText("You are signed out on this device.")).toBeVisible();
    }

    gateway.state = "up";
    gateway.requests.length = 0;
    const logouts = () => gateway.requests.filter((request) => request === "POST /api/auth/logout");
    const retryInOther = () => other.evaluate(() => window.dispatchEvent(new Event("online")));
    // The other tab tries again while the sign-in is under way, and after it.
    const answer = gateway.hold("/api/auth/login");
    await page.getByLabel("Email").fill(ADA.email);
    await page.getByLabel("Password").fill(ADA.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect.poll(() => gateway.requests).toContain("POST /api/auth/login");
    await retryInOther();
    await other.waitForTimeout(500);
    expect(logouts()).toEqual([]);
    answer();
    await expect(page.locator(".shell")).toBeVisible();
    await waitForRealtimeConnected(page);
    await retryInOther();
    await expect(other.getByText("You are signed out on this device.")).toHaveCount(0);
    expect(logouts()).toEqual([]);
    await page.reload();
    await expect(page.getByText("hello everyone")).toBeVisible();
  });
});

/** Keeps the storage busy, as a slow device would, until the returned function is called. */
async function slowStorage(context: BrowserContext, gateway: Gateway): Promise<() => Promise<void>> {
  const busy = await context.newPage();
  await busy.goto(gateway.app.url("/api/health"));
  await busy.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("confab-device-copy");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const store = database.transaction("state", "readwrite").objectStore("state");
    const keepBusy = (): void => {
      store.get("state").onsuccess = keepBusy;
    };
    await new Promise<void>((resolve) => {
      store.get("state").onsuccess = () => {
        resolve();
        keepBusy();
      };
    });
  });
  return () => busy.close();
}

test("a session that ended wipes the copy even when the storage was slow to open", async ({ page, context }) => {
  await withTeam(async (team) => {
    const { gateway } = team;
    await openBoth(page, team);
    await page.goto("about:blank");
    await context.clearCookies();
    const ready = await slowStorage(context, gateway);
    await page.goto(gateway.app.url("/"));
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await ready();
    await expect
      .poll(async () => JSON.stringify(await readStored(page).catch(() => "the secret plan")))
      .not.toContain("the secret plan");
    await passSaves(page);
    expect(JSON.stringify(await readStored(page))).not.toContain("hello everyone");
  });
});

test("a session that ended elsewhere wipes the copy, in an open tab and at the next opening", async ({ page }) => {
  await withTeam(async (team) => {
    const { gateway, admin } = team;
    const endAllOthers = async (): Promise<void> => {
      const devices = (await admin.get("/api/auth/sessions")).json<{
        sessions: { id: string; current: boolean }[];
      }>();
      for (const { id, current } of devices.sessions) {
        if (!current) {
          expect((await admin.delete(`/api/auth/sessions/${id}`)).ok).toBe(true);
        }
      }
    };
    await openBoth(page, team);
    await endAllOthers();
    await expect(page).toHaveURL(gateway.app.url("/signin"));
    await expect.poll(async () => (await readStored(page)).conversations).toEqual({});
    await passSaves(page);
    await expectNothingStored(page);

    await openBoth(page, team);
    await page.goto("about:blank");
    await endAllOthers();
    await page.goto(gateway.app.url("/"));
    await expect(page).toHaveURL(gateway.app.url("/signin"));
    await passSaves(page);
    await expectNothingStored(page);
  });
});

test("a different Member never sees or keeps the copy of the one before", async ({ page, context }) => {
  await withTeam(async (team) => {
    const { gateway, bob } = team;
    await sendMessage(team.admin, team.plansId, { body: "only while Ada is signed in" });
    await openBoth(page, team);
    await composer(page).fill("a thought of Ada's");
    await expectStored(page, "a thought of Ada's");
    await sendMessage(bob.client, team.generalId, { body: "for both" });
    await expectStored(page, ADA.email);

    // The session is gone without a sign-out, and Bob signs in.
    await page.goto("about:blank");
    await context.clearCookies();
    await signInThroughUi(page, gateway.app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    await expectStored(page, bob.email);
    const stored = await readStored(page);
    expect(JSON.stringify(stored)).not.toContain(ADA.email);
    expect(JSON.stringify(stored)).not.toContain("only while Ada is signed in");
    expect(stored.drafts).toEqual({});
    expect(stored.state.state!.userId).toBe(bob.userId);

    // Even when the session changes behind Confab's back, nothing of Bob's copy survives the answer.
    await page.goto("about:blank");
    const login = await context.request.post(gateway.app.url("/api/auth/login"), {
      data: { email: ADA.email, password: ADA.password },
      headers: { origin: gateway.app.baseUrl },
    });
    expect(login.ok()).toBe(true);
    gateway.requests.length = 0;
    const answer = gateway.hold("/api/opening");
    await page.goto(gateway.app.url("/"));
    await expect(page.locator(".shell")).toBeVisible();
    await composer(page).fill("typed as Bob");
    await page.keyboard.press("Enter");
    answer();
    await waitForRealtimeConnected(page);
    await expect(composer(page)).toHaveValue("");
    await expectStored(page, ADA.email);
    await passSaves(page);
    expect(JSON.stringify(await readStored(page))).not.toContain(bob.email);
    expect((await readStored(page)).drafts).toEqual({});
    // What was asked for as Bob was never sent as Ada.
    expect(gateway.requests.filter((request) => /^POST .*\/messages$/.test(request))).toEqual([]);
  });
});

test("a copy that the server didn't confirm for 7 days is wiped, all of it or one Conversation", async ({ page }) => {
  await withTeam(async (team) => {
    const { gateway, plansId } = team;
    await openBoth(page, team);
    await changeStored(page, gateway, { store: "conversations", only: plansId, ageMs: 7 * DAY_MS + 60_000 });
    gateway.state = "down";
    gateway.disconnect();
    // The list of what is kept says so too; the content alone is enough to not show it.
    gateway.state = "up";
    const release = gateway.hold("/api/opening");
    await page.goto(gateway.app.url("/channels/plans"));
    await expect(page.getByRole("heading", { level: 2, name: "#plans" })).toBeVisible();
    await expect(page.getByText("the secret plan")).toHaveCount(0);
    release();
    await expect(page.getByText("the secret plan")).toBeVisible();
    await waitForRealtimeConnected(page);
    await passSaves(page);

    await changeStored(page, gateway, { store: "state", ageMs: 7 * DAY_MS + 60_000 });
    const releaseAgain = gateway.hold("/api/opening");
    await page.goto(gateway.app.url("/channels/plans"));
    await expect(page.getByText("Checking the deployment state.")).toBeVisible();
    await expect(page.getByText("the secret plan")).toHaveCount(0);
    await expectNothingStored(page);
    releaseAgain();
    await expect(page.getByText("the secret plan")).toBeVisible();
  });
});

test("losing access to one Conversation wipes it, in an open tab and at the next opening", async ({ page }) => {
  await withTeam(async (team) => {
    const { gateway, admin, bob, plansId } = team;
    const remove = (): Promise<unknown> => admin.delete(`/api/channels/${plansId}/members/${bob.userId}`);
    await signInThroughUi(page, gateway.app, bob.email, bob.password);
    const openPlans = async (): Promise<void> => {
      await page.goto(gateway.app.url("/channels/plans"));
      await expect(page.getByText("the secret plan")).toBeVisible();
      await waitForRealtimeConnected(page);
      await expectStored(page, "the secret plan");
      await composer(page).fill("a plan of mine");
      await expectStored(page, "a plan of mine");
      await page.goto(gateway.app.url("/"));
      await waitForRealtimeConnected(page);
      await passSaves(page);
      await expectStored(page, "the secret plan");
    };
    const expectGone = async (): Promise<void> => {
      await expect.poll(async () => JSON.stringify(await readStored(page))).not.toContain("the secret plan");
      await passSaves(page);
      const stored = await readStored(page);
      expect(Object.keys(stored.conversations)).not.toContain(plansId);
      expect(stored.drafts).toEqual({});
      expect(JSON.stringify(stored.shell)).not.toContain('"plans"');
      // The rest stays.
      expect(JSON.stringify(stored)).toContain("hello everyone");
    };
    await openPlans();
    await remove();
    await expectGone();

    // Back in while the tab is open, a Draft is kept again.
    await admin.post(`/api/channels/${plansId}/members`, { json: { userId: bob.userId } });
    await openPhoneHome(page);
    await page.getByRole("link", { name: "#plans" }).click();
    await expect(page.getByText("the secret plan")).toBeVisible();
    await composer(page).fill("another plan");
    await expectStored(page, "another plan");
    await openPlans();
    await page.goto("about:blank");
    await remove();
    await page.goto(gateway.app.url("/channels/plans"));
    await expect(page.getByRole("heading", { name: "Channel unavailable" })).toBeVisible();
    await expect(page.getByText("the secret plan")).toHaveCount(0);
    await expectGone();
  });
});

test("a refused request wipes the Conversation, even when the list can't be loaded again", async ({ page }) => {
  await withTeam(async (team) => {
    const { gateway, admin, bob, plansId } = team;
    await signInThroughUi(page, gateway.app, bob.email, bob.password);
    // This tab never hears that Bob was removed.
    await page.routeWebSocket(/\/ws(\?|$)/, (connection) => {
      const server = connection.connectToServer();
      server.onMessage((message) => {
        if (!String(message).includes('"removed":true')) {
          connection.send(message);
        }
      });
    });
    await page.goto(gateway.app.url("/channels/plans"));
    await expect(page.getByText("the secret plan")).toBeVisible();
    await waitForRealtimeConnected(page);
    await expectStored(page, "the secret plan");
    await page.route("**/api/conversations", (route) => route.abort());
    await admin.delete(`/api/channels/${plansId}/members/${bob.userId}`);
    await passSaves(page);
    await expectStored(page, "the secret plan");

    await composer(page).fill("am I still here?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect.poll(async () => JSON.stringify(await readStored(page))).not.toContain("the secret plan");
    await passSaves(page);
    const stored = await readStored(page);
    expect(Object.keys(stored.conversations)).not.toContain(plansId);
    expect(JSON.stringify(stored.shell)).not.toContain('"plans"');
    // A screen that still shows it does not go on asking.
    const asked = gateway.requests.length;
    await page.waitForTimeout(1_000);
    expect(gateway.requests.length - asked).toBeLessThan(5);
  });
});

test("keeps nothing for a Member who chose that at sign-in, for the whole session", async ({ page }) => {
  await withTeam(async ({ gateway }) => {
    await page.goto(gateway.app.url("/signin"));
    await page.getByLabel("Don't keep Messages on this device").check();
    await signInThroughUiFormOnly(page);
    await expect(page.getByText("hello everyone")).toBeVisible();
    await waitForRealtimeConnected(page);
    // A Draft lasts while the tab is open.
    await composer(page).fill("half a thought");
    await passSaves(page);
    await expectNothingStored(page);
    await openPhoneHome(page);
    await page.getByRole("link", { name: "#plans" }).click();
    await expect(page.getByText("the secret plan")).toBeVisible();
    await openPhoneHome(page);
    await page.getByRole("link", { name: "#general" }).click();
    await expect(composer(page)).toHaveValue("half a thought");
    for (let round = 0; round < 2; round += 1) {
      const answer = gateway.hold("/api/opening");
      await page.goto(gateway.app.url("/"));
      await expect(page.getByText("Checking the deployment state.")).toBeVisible();
      await expect(page.getByText("hello everyone")).toHaveCount(0);
      answer();
      await expect(page.getByText("hello everyone")).toBeVisible();
      await waitForRealtimeConnected(page);
      await passSaves(page);
      await expectNothingStored(page);
    }
  });
});

/** Turns two-factor sign-in on for Ada, on another device. */
async function turnOnTwoFactor(admin: HttpClient): Promise<Authenticator> {
  const started = await admin.post("/api/auth/me/two-factor", { json: { password: ADA.password } });
  const authenticator = createAuthenticator(started.json<{ secret: string }>().secret);
  const confirmed = await admin.post("/api/auth/me/two-factor/confirm", {
    json: { code: await authenticator.next() },
  });
  expect(confirmed.status).toBe(200);
  return authenticator;
}

for (const keeps of [true, false]) {
  test(`shows and stores nothing before the second sign-in step, then ${keeps ? "keeps a copy" : "still keeps nothing when that was chosen"}`, async ({ page, context }) => {
    await withTeam(async (team) => {
      const { gateway, admin } = team;
      const authenticator = await turnOnTwoFactor(admin);
      await page.goto(gateway.app.url("/signin"));
      await expect(page.getByLabel("Email")).toBeVisible();
      if (!keeps) {
        await page.getByLabel("Don't keep Messages on this device").check();
      }
      gateway.requests.length = 0;
      await page.getByLabel("Email").fill(ADA.email);
      await page.getByLabel("Password").fill(ADA.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page.getByRole("heading", { name: "Two-factor sign-in" })).toBeVisible();

      const apiRequests = () => gateway.requests.filter((request) => /(api|ws)/.test(request));
      await passSaves(page);
      expect(apiRequests()).toEqual(["POST /api/auth/login"]);
      expect(await context.cookies()).toEqual([]);
      await expectNothingStored(page);
      // A reload between the steps starts over, and has nothing to show either.
      await page.reload();
      await expect(page.getByLabel("Email")).toBeVisible();
      await expect(page.locator(".shell")).toHaveCount(0);
      await expectNothingStored(page);

      if (!keeps) {
        await page.getByLabel("Don't keep Messages on this device").check();
      }
      await page.getByLabel("Email").fill(ADA.email);
      await page.getByLabel("Password").fill(ADA.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      const code = page.getByLabel("Code", { exact: true });
      await expect(code).toBeVisible();
      gateway.requests.length = 0;
      await code.fill(await authenticator.next());
      await page.keyboard.press("Enter");
      await expect(page.getByText("hello everyone")).toBeVisible();
      await waitForRealtimeConnected(page);
      // The opening answer has all that the first screen needs, the two-factor state too.
      expect(apiRequests().filter((request) => request.startsWith("GET /api/"))).toEqual(["GET /api/opening"]);
      if (keeps) {
        await expectStored(page, "hello everyone");
      } else {
        await passSaves(page);
        await expectNothingStored(page);
      }
    });
  });
}

async function signInThroughUiFormOnly(page: Page): Promise<void> {
  await page.getByLabel("Email").fill(ADA.email);
  await page.getByLabel("Password").fill(ADA.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator(".shell")).toBeVisible();
}

for (const outage of ["down", "bad gateway"] as const) {
  test(`opens without the server (${outage}), and updates by itself when it is back`, async ({ page }) => {
    await withTeam(async (team) => {
      const { gateway, bob, plansId } = team;
      await openBoth(page, team);
      await expect
        .poll(() => page.evaluate(async () => (await caches.keys()).length))
        .toBeGreaterThan(0);
      await page.goto("about:blank");
      gateway.state = outage;
      gateway.disconnect();
      await page.goto(gateway.app.url("/channels/plans"));
      await expect(inTimeline(page, "the secret plan")).toBeVisible();
      await expect(page.getByTestId("not-connected")).toHaveText("Not connected");

      // It can be read and written, but nothing that needs the server is offered.
      await composer(page).fill("for later");
      await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
      await page.keyboard.press("Enter");
      await expect(composer(page)).toHaveValue(/for later/);
      await composer(page).fill("for later");
      await inTimeline(page, "the secret plan").hover();
      await expect(page.getByTestId("message-more-button")).toHaveCount(0);
      await expect(page.locator(".conversation-header-actions")).toHaveJSProperty("inert", true);
      await openPhoneHome(page);
      await expect(page.locator(".sidebar-tools")).toHaveJSProperty("inert", true);
      // Other kept Conversations open too.
      await page.getByRole("link", { name: "#general" }).click();
      await expect(inTimeline(page, "hello everyone")).toBeVisible();
      await openPhoneHome(page);
      await page.getByRole("link", { name: "#plans" }).click();
      await composer(page).fill("for later");

      await sendMessage(bob.client, plansId, { body: "sent during the outage" });
      gateway.state = "up";
      await expect(inTimeline(page, "sent during the outage")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("not-connected")).toHaveCount(0);
      await expect(composer(page)).toHaveValue("for later");
      await page.getByRole("button", { name: "Send" }).click();
      await expect(inTimeline(page, "for later")).toBeVisible();
    });
  });
}

test("runs the newest build whenever the server can be reached", async ({ page, context }) => {
  await withTeam(async (team) => {
    const { gateway } = team;
    await openBoth(page, team);
    await expect.poll(() => page.evaluate(async () => (await caches.keys()).length)).toBe(1);
    const scripts = () =>
      page.evaluate(() => document.querySelector('script[type="module"]')!.getAttribute("src"));
    const old = (await scripts())!;
    const renamed = old.replace(".js", ".newbuild.js");
    await composer(page).fill("written before the update");
    await expectStored(page, "written before the update");
    const behind = await context.newPage();
    await behind.goto(gateway.app.url("/"));
    await waitForRealtimeConnected(behind);
    gateway.newBuild = true;
    await page.goto(gateway.app.url("/"));
    expect(await scripts()).toBe(renamed);
    await expect(page.getByText("hello everyone")).toBeVisible();
    // The server can't send a Draft again, so an update keeps it.
    await page.goto(gateway.app.url("/channels/plans"));
    await expect(composer(page)).toHaveValue("written before the update");
    // So does a tab that still runs the old build, and nothing else of it is kept.
    await sendMessage(team.bob.client, team.generalId, { body: "seen by both builds" });
    await expect(behind.getByText("seen by both builds")).toBeVisible();
    await composer(behind).fill("written in the old build");
    await expectStored(page, "written in the old build");
    await behind.close();
    await page.goto(gateway.app.url("/"));
    await expect(composer(page)).toHaveValue("written in the old build");

    // The old build opened without the server. It makes way as soon as the server is back.
    await expect
      .poll(() =>
        page.evaluate(async () => (await (await caches.match("/"))?.text())?.includes("newbuild")),
      )
      .toBe(true);
    await waitForRealtimeConnected(page);
    await expectStored(page, "hello everyone");
    await page.goto("about:blank");
    gateway.newBuild = false;
    gateway.state = "down";
    gateway.disconnect();
    await page.goto(gateway.app.url("/"));
    await expect(page.getByTestId("not-connected")).toBeVisible();
    expect(await scripts()).toBe(renamed);
    gateway.state = "up";
    await expect.poll(() => scripts().catch(() => null), { timeout: 20_000 }).toBe(old);
    await expect(page.getByText("hello everyone")).toBeVisible();
    await expect(composer(page)).toHaveValue("written in the old build");
  });
});

for (const [what, script] of [
  ["missing", () => Object.defineProperty(globalThis, "indexedDB", { value: undefined })],
  [
    "refused",
    () => {
      IDBFactory.prototype.open = () => {
        throw new DOMException("Refused", "SecurityError");
      };
    },
  ],
  [
    "silent",
    () => {
      IDBFactory.prototype.open = () => ({}) as IDBOpenDBRequest;
    },
  ],
  [
    "full",
    () => {
      IDBObjectStore.prototype.put = () => {
        throw new DOMException("Full", "QuotaExceededError");
      };
    },
  ],
] as const) {
  test(`works as without a copy when the browser's storage is ${what}`, async ({ page }) => {
    await withTeam(async ({ gateway }) => {
      await page.addInitScript(script);
      await signInThroughUi(page, gateway.app, ADA.email, ADA.password);
      await expect(page.getByText("hello everyone")).toBeVisible();
      await composer(page).fill("still works");
      await page.getByRole("button", { name: "Send" }).click();
      await expect(inTimeline(page, "still works")).toBeVisible();
      // It shows before the server has it, and a reload would cancel the sending.
      await expect(page.locator(".message-state--pending")).toHaveCount(0);
      await page.reload();
      await expect(inTimeline(page, "still works")).toBeVisible();
      await waitForRealtimeConnected(page);
      await signOutThroughUi(page);
      await expect(page).toHaveURL(gateway.app.url("/signin"));
      await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    });
  });
}

test("a damaged copy is thrown away", async ({ page }) => {
  await withTeam(async (team) => {
    await openBoth(page, team);
    for (const store of ["conversations", "shell", "state", "drafts"]) {
      await composer(page).fill("half a thought");
      await expectStored(page, "half a thought");
      await changeStored(page, team.gateway, { store, garbage: true });
      await page.goto(team.gateway.app.url("/channels/plans"));
      await expect(page.getByText("the secret plan")).toBeVisible();
      await waitForRealtimeConnected(page);
      await expect.poll(async () => JSON.stringify(await readStored(page))).not.toContain("broken");
      await page.goto(team.gateway.app.url("/channels/plans"));
      await expectStored(page, "the secret plan");
    }
  });
});
