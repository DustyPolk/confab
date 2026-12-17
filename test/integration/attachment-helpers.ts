import { expect } from "vitest";

import {
  completeFirstRunSetup,
  joinViaInvite,
  startApp,
  type HttpClient,
  type JoinedMember,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  Message,
  MessageListResponse,
} from "../../src/shared/api";

export const ADMIN_INPUT = {
  workspaceName: "Attachments Workspace",
  email: "admin-attachments@example.test",
  handle: "admin-attachments",
  displayName: "Admin Attachments",
  password: "correct-horse-battery",
} as const;

export async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options?: StartAppOptions,
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

export interface AdminSession {
  client: HttpClient;
  session: AuthSessionResponse;
}

export async function setupAdmin(
  app: RunningApp,
  input: Partial<typeof ADMIN_INPUT> = {},
): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, { ...ADMIN_INPUT, ...input });
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

export interface MemberSession extends JoinedMember {
  client: HttpClient;
  session: AuthSessionResponse;
  userId: string;
}

export async function joinMember(
  app: RunningApp,
  admin: AdminSession,
  suffix: string,
  displayName?: string,
): Promise<MemberSession> {
  const joined = await joinViaInvite(app, admin.client, {
    email: `${suffix}@example.test`,
    handle: suffix,
    displayName: displayName ?? suffix,
  });
  const session = joined.response.json<AuthSessionResponse>();
  return { ...joined, session, userId: session.user.id };
}

export function messagePath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/messages`;
}

export async function listMessages(
  client: HttpClient,
  conversationId: string,
): Promise<{ status: number; body: MessageListResponse; bodyText: string }> {
  const response = await client.get(messagePath(conversationId));
  return {
    status: response.status,
    body: response.json<MessageListResponse>(),
    bodyText: response.bodyText,
  };
}

export function expectError(
  response: { status: number; json: <T>() => T },
  status: number,
  code: string,
): ApiErrorBody {
  expect(response.status).toBe(status);
  const body = response.json<ApiErrorBody>();
  expect(body.error.code).toBe(code);
  return body;
}

/**
 * Asserts a claim rejection is a 422 `validation_failed` response with only an
 * `attachmentIds` field error matching `expectedMessage`, and returns the
 * server's message for further assertions.
 */
export function expectAttachmentFields(
  response: { status: number; json: <T>() => T },
  expectedMessage: string | RegExp,
): string {
  expect(response.status).toBe(422);
  const body = response.json<ApiErrorBody>();
  expect(body.error.code).toBe("validation_failed");
  expect(Object.keys(body.error.fields ?? {})).toEqual(["attachmentIds"]);
  const message = body.error.fields?.attachmentIds ?? "";
  if (typeof expectedMessage === "string") {
    expect(message).toBe(expectedMessage);
  } else {
    expect(message).toMatch(expectedMessage);
  }
  return message;
}

/** Deterministic bytes for round-trip checks (independent of the server). */
export function testBytes(length: number, seed = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + seed) & 0xff;
  }
  return bytes;
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/** Asserts that a Message carries exactly the expected Attachment metadata. */
export function expectMessageAttachments(
  message: Message,
  expected: readonly { id: string; filename: string; contentType: string; byteSize: number }[],
): void {
  expect(message.attachments).toEqual(expected);
}
