/** What the probes share. Also for the probes you write for one change. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { AuthSessionResponse, Message, MessageListResponse } from "../../src/shared/api";
import { NOTE_FORMAT, encodeUpdate, type Note } from "../../src/shared/notes";
import { RATE_LIMIT_POLICIES } from "../../src/worker/config";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  pollUntil,
  PROJECT_ROOT,
  tinyPngBytes,
  uploadPendingAttachment,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
} from "../harness";
import { workspaceSqlitePath } from "../integration/workspace-db";

/** Where a probe keeps a screenshot or an observation; the report lists it. */
export function evidence(name: string, content?: unknown): string {
  const file = path.join(process.env.VERIFY_EVIDENCE!, name);
  mkdirSync(path.dirname(file), { recursive: true });
  if (content !== undefined) {
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  return file;
}

/** Limits high enough that a probe sees a route's real answer and not 429. */
export const NO_RATE_LIMITS: Record<string, string> = Object.fromEntries(
  Object.values(RATE_LIMIT_POLICIES).map(({ maxEnvVar }) => [maxEnvVar, "1000000"]),
);

export interface Route {
  method: string;
  path: string;
  auth: "public" | "webhook" | "bot" | "member" | "admin";
}

/** The route table as src/worker/app.ts declares it, so that a new route is probed without anyone adding it. */
export function routes(): Route[] {
  const source = readFileSync(path.join(PROJECT_ROOT, "src/worker/app.ts"), "utf8");
  const declared = source.match(/\br\.(public|webhook|bot|member|admin)\(/g) ?? [];
  const parsed = [...source.matchAll(/\br\.(public|webhook|bot|member|admin)\(\s*"([A-Z]+)",\s*"([^"]+)"/g)].map(
    ([, auth, method, route]) => ({ auth, method, path: route }) as Route,
  );
  if (parsed.length < 100 || parsed.length !== declared.length) {
    throw new Error(`Read ${parsed.length} of ${declared.length} routes: the shape of the route table changed, so update routes()`);
  }
  return parsed;
}

export interface Person {
  client: HttpClient;
  id: string;
  handle: string;
  email: string;
  password: string;
}

export interface World {
  admin: Person;
  /** Made the private Channel and everything in it. */
  alice: Person;
  /** A Member who is not in it. Neither is the Admin. */
  mallory: Person;
  generalId: string;
  /** A real value from the private Channel for each path parameter that names something in a Conversation. */
  secret: Record<string, string>;
}

/**
 * A Workspace with one private Channel that holds one of everything, all marked with `mark`. A Link
 * preview needs a page, so there is one only with `link`, in an app that may fetch it.
 */
export async function buildWorld(app: RunningApp, mark: string, link?: string): Promise<World> {
  const setup = await completeFirstRunSetup(app, { email: "admin@verify.test", handle: "vera" });
  const session = ok(setup.response, 201).json<AuthSessionResponse>();
  const admin: Person = { client: setup.client, id: session.user.id, ...setup.input };
  const alice = await join(app, admin, "alice");
  const mallory = await join(app, admin, "mallory");
  const { client } = alice;

  const channelId = (await createChannel(client, { slug: `${mark}-room`, visibility: "private" })).channel.id;
  const file = await uploadPendingAttachment(client, { filename: `${mark}.png`, contentType: "image/png", bytes: tinyPngBytes() });
  // Releases up to 0.8.2-beta.1, which the upgrade starts from, don't have the route.
  const added = await client.put(`/api/attachments/${file.attachment.id}/preview`, { body: tinyPngBytes() });
  if (added.status !== 404) {
    ok(added, 201);
  }
  // Not `sendMessage`, which knows only the answers of this source: the upgrade probe fills the release.
  const create = async (url: string, json: unknown): Promise<any> => ok(await client.post(url, { json }), 201).json();
  const { message: root } = await create(`/api/conversations/${channelId}/messages`, {
    body: `${mark} root @mallory ${link ?? ""}`,
    attachmentIds: [file.attachment.id],
    clientMessageId: randomUUID(),
  });
  const preview =
    link === undefined
      ? undefined
      : await pollUntil(async () => (await allMessages(client, channelId)).find(({ id }) => id === root.id)?.linkPreview);
  await create(`/api/conversations/${channelId}/threads/${root.id}/replies`, { body: `${mark} reply @mallory`, clientMessageId: randomUUID() });
  const { project } = await create(`/api/channels/${channelId}/projects`, { name: `${mark} project` });
  const { task } = await create(`/api/projects/${project.id}/tasks`, { title: `${mark} task` });
  const charted = await create(`/api/projects/${project.id}/charts`, { type: "column", groupBy: "due", splitBy: "priority" });
  const { whiteboard } = await create(`/api/channels/${channelId}/whiteboards`, { name: `${mark} board` });
  const { note } = await create(`/api/channels/${channelId}/notes`, { name: `${mark} note` });
  const { webhook } = await create(`/api/channels/${channelId}/webhooks`, { name: `${mark} hook` });
  const scheduled = await client.post("/api/scheduled-messages", {
    json: {
      conversationId: channelId,
      body: `${mark} scheduled`,
      sendAt: new Date(Date.now() + 86_400_000).toISOString(),
      clientMessageId: randomUUID(),
    },
  });
  await create(`/api/conversations/${channelId}/pins`, { messageId: root.id });

  return {
    admin,
    alice,
    mallory,
    generalId: session.generalChannel.id,
    secret: {
      channelId,
      conversationId: channelId,
      messageId: root.id,
      rootMessageId: root.id,
      attachmentId: file.attachment.id,
      projectId: project.id,
      taskId: task.id,
      chartId: charted.project.charts[0].id,
      whiteboardId: whiteboard.id,
      noteId: note.id,
      webhookId: webhook.id,
      // Releases up to 0.8.0-beta.1, which the upgrade starts from, don't have the route.
      ...(scheduled.status === 404 ? {} : { scheduledMessageId: ok(scheduled, 201).json<any>().scheduledMessage.id }),
      ...(preview === undefined ? {} : { previewId: preview.id }),
    },
  };
}

export async function join(app: RunningApp, admin: Person, handle: string): Promise<Person> {
  const joined = await joinViaInvite(app, admin.client, { handle, email: `${handle}@verify.test` });
  return { ...joined, id: joined.response.json<AuthSessionResponse>().user.id };
}

/** The response, if it has this status; otherwise an error that shows what the server said. */
export function ok(response: HttpResponse, status = 200): HttpResponse {
  if (response.status !== status) {
    throw new Error(`${response.url} answered ${response.status}, not ${status}: ${response.bodyText.slice(0, 500)}`);
  }
  return response;
}

/** All root Messages of a Conversation, oldest first, through the API's pages. */
export async function allMessages(client: HttpClient, conversationId: string): Promise<Message[]> {
  const found: Message[] = [];
  let before: string | null = null;
  do {
    const query: string = before === null ? "" : `&before=${encodeURIComponent(before)}`;
    const page: MessageListResponse = ok(
      await client.get(`/api/conversations/${conversationId}/messages?limit=100${query}`),
    ).json();
    found.push(...page.messages);
    before = page.nextBeforeCursor;
  } while (before !== null);
  return found.sort((a, b) => a.sequence - b.sequence);
}

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export const messageId = (): string => randomUUID();

/** Problems that SQLite itself finds in the Workspace database, and its schema version. Stop the app first. */
export async function checkDatabase(dataDir: string): Promise<{ problems: unknown[]; schemaVersion: number }> {
  const db = new DatabaseSync(await workspaceSqlitePath(dataDir));
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all().filter((row) => row["integrity_check"] !== "ok");
    const { version } = db.prepare("SELECT max(version) AS version FROM schema_migrations").get() as { version: number };
    return { problems: [...integrity, ...db.prepare("PRAGMA foreign_key_check").all()], schemaVersion: version };
  } finally {
    db.close();
  }
}

/** Creates a Note with `updates` in it. */
export async function createNote(client: HttpClient, channelId: string, name: string, updates: readonly Uint8Array[]): Promise<string> {
  const { note } = ok(await client.post(`/api/channels/${channelId}/notes`, { json: { name } }), 201).json<{ note: Note }>();
  await saveUpdates(client, note.id, updates);
  return note.id;
}

export async function saveUpdates(client: HttpClient, noteId: string, updates: readonly Uint8Array[]): Promise<void> {
  for (const update of updates) {
    ok(await client.post(`/api/notes/${noteId}/updates`, { json: { format: NOTE_FORMAT, update: encodeUpdate(update) } }));
  }
}
