/** Polls: one vote of each Member, the same on every screen, for the people of the Conversation only. */
import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import type { Message } from "../../src/shared/api";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { connectRealtime, sendMessage, waitForRealtimeEvent, type HttpClient } from "../harness";
import { allMessages, buildWorld, evidence, join, NO_RATE_LIMITS, ok } from "./lib";

const create = async (client: HttpClient, conversationId: string, multiple = false): Promise<string> =>
  ok(
    await client.post(`/api/conversations/${conversationId}/messages`, {
      json: { body: "mark question", clientMessageId: randomUUID(), poll: { options: ["Red", "Green", "Blue"], multiple } },
    }),
    201,
  ).json<{ message: Message }>().message.id;
const vote = (client: HttpClient, id: string, ...options: number[]) =>
  client.put(`/api/messages/${id}/poll/vote`, { json: { options } });
const votes = async (client: HttpClient, conversationId: string, id: string) =>
  (await allMessages(client, conversationId))
    .find((message) => message.id === id)
    ?.poll?.options.map(({ voters }) => voters.map(({ handle }) => handle).sort());

test("an answer that comes late doesn't bring back an older vote", async ({ page, context }) => {
  await withApp(async (app) => {
    const { alice, mallory, generalId } = await buildWorld(app, "mark");
    const id = await create(mallory.client, generalId);
    await signInThroughUi(page, app, alice.email, alice.password);
    const second = await context.newPage();
    for (const tab of [page, second]) {
      await tab.goto(app.url(`/channels/general`));
      await waitForRealtimeConnected(tab);
    }
    let answer = (): void => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/poll/vote", async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    });
    const choice = (tab: typeof page, name: string) => tab.getByTestId("poll").getByRole("button", { name });

    await choice(page, "Red").click();
    await expect(choice(second, "Red 1 vote")).toHaveAttribute("aria-pressed", "true");
    await choice(second, "Green").click();
    await expect(choice(second, "Green 1 vote")).toHaveAttribute("aria-pressed", "true");
    const late = page.waitForResponse("**/poll/vote");
    answer();
    await (await late).finished();
    for (const tab of [page, second]) {
      await expect(choice(tab, "Green 1 vote")).toHaveAttribute("aria-pressed", "true");
      await expect(choice(tab, "Red 0 votes")).toHaveAttribute("aria-pressed", "false");
    }
    await page.screenshot({ path: evidence("polls/voted.png") });
    expect(await votes(alice.client, generalId, id)).toEqual([[], ["alice"], []]);
  }, { env: NO_RATE_LIMITS });
});

test("votes at the same moment count once each, and none after it closes", async () => {
  await withApp(async (app) => {
    const world = await buildWorld(app, "mark");
    const { alice, generalId } = world;
    const people = [world.mallory, world.admin, await join(app, world.admin, "bob")];
    const id = await create(alice.client, generalId);
    await Promise.all(people.flatMap(({ client }) => [0, 1, 2, 0, 1, 2].map(async (option) => ok(await vote(client, id, option)))));
    for (const { client } of people) ok(await vote(client, id, 2));
    expect(await votes(alice.client, generalId, id)).toEqual([[], [], people.map(({ handle }) => handle).sort()]);

    const racing = people.map(({ client }) => vote(client, id, 0));
    ok(await alice.client.post(`/api/messages/${id}/poll/close`));
    const taken = (await Promise.all(racing)).map(({ status }) => status);
    const final = await votes(alice.client, generalId, id);
    expect(final?.[0]).toHaveLength(taken.filter((status) => status === 200).length);
    for (const { client } of people) ok(await vote(client, id, 1), 409);
    expect(await votes(alice.client, generalId, id)).toEqual(final);
  }, { env: NO_RATE_LIMITS });
});

test("nobody outside learns of a Poll, and access ends with the Channel", async () => {
  await withApp(async (app) => {
    const { alice, mallory, admin, generalId, secret } = await buildWorld(app, "mark");
    const channelId = secret.channelId!;
    const outside = await connectRealtime(app, admin.client);
    const members = `/api/channels/${channelId}/members`;
    ok(await alice.client.post(members, { json: { userId: mallory.id } }));
    const id = await create(alice.client, channelId, true);
    ok(await vote(mallory.client, id, 0, 1));
    ok(await alice.client.delete(`${members}/${mallory.id}`));
    for (const { client } of [mallory, admin]) {
      expect((await vote(client, id, 2)).bodyText).toBe(ok(await vote(client, "msg_none", 2), 404).bodyText);
    }
    expect(await votes(alice.client, channelId, id)).toEqual([["mallory"], ["mallory"], []]);
    const fence = await sendMessage(alice.client, generalId, { body: "fence" });
    await waitForRealtimeEvent(outside, "message.created", (event) => JSON.stringify(event).includes(fence.message.id));
    expect(JSON.stringify(outside.messages)).not.toContain("mark question");
    outside.terminate();
  }, { env: NO_RATE_LIMITS });
});
