import { parseOneTimeTokenFromFragment } from "../../src/shared/one-time-token-link";
import type { RunningApp } from "./app";
import type { HttpClient, HttpResponse } from "./http";
import {
  uniqueDisplayName,
  uniqueEmail,
  uniqueHandle,
  uniquePassword,
} from "./ids";

export interface CreateInviteResult {
  response: HttpResponse;
  inviteUrl: string;
  /** Raw single-use token read from the invite URL fragment; never persisted by helpers. */
  token: string;
}

/**
 * Extracts the raw invite token from a one-time invite URL. Fails loudly when
 * the URL does not carry the token in its fragment (the privacy contract).
 */
export function extractInviteToken(inviteUrl: string): string {
  const parsed = new URL(inviteUrl);
  const token = parseOneTimeTokenFromFragment(parsed.hash);
  if (token === null) {
    throw new Error(`Invite URL does not carry a token in its fragment: ${inviteUrl}`);
  }
  return token;
}

/** Creates an invite through the Admin API and returns its one-time raw token. */
export async function createInvite(client: HttpClient, email: string): Promise<CreateInviteResult> {
  const response = await client.post("/api/admin/invites", { json: { email } });
  if (response.status !== 201) {
    throw new Error(
      `Invite creation for ${email} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ inviteUrl?: unknown }>();
  if (typeof body.inviteUrl !== "string") {
    throw new Error(`Invite creation response is missing inviteUrl: ${response.bodyText}`);
  }
  return { response, inviteUrl: body.inviteUrl, token: extractInviteToken(body.inviteUrl) };
}

export interface AcceptInviteInput {
  handle: string;
  displayName: string;
  password: string;
  /** Extra body fields for negative tests (for example an attempted email override). */
  extraFields?: Record<string, unknown>;
}

/** Submits POST /api/invites/accept with the raw token in the JSON body. */
export function acceptInvite(
  client: HttpClient,
  token: string,
  input: AcceptInviteInput,
  options: { origin?: string | null } = {},
): Promise<HttpResponse> {
  return client.post("/api/invites/accept", {
    json: {
      ...input.extraFields,
      token,
      handle: input.handle,
      displayName: input.displayName,
      password: input.password,
    },
    ...options,
  });
}

export interface JoinViaInviteOptions {
  email?: string;
  handle?: string;
  displayName?: string;
  password?: string;
}

export interface JoinedMember {
  invite: CreateInviteResult;
  /** Fresh cookie-jar client holding the newly issued Member session. */
  client: HttpClient;
  response: HttpResponse;
  email: string;
  handle: string;
  displayName: string;
  password: string;
}

/**
 * End-to-end helper for later suites: an Admin creates an invite and a fresh
 * browser-like client accepts it, returning the signed-in Member client.
 */
export async function joinViaInvite(
  app: RunningApp,
  adminClient: HttpClient,
  options: JoinViaInviteOptions = {},
): Promise<JoinedMember> {
  const email = options.email ?? uniqueEmail("member");
  const handle = options.handle ?? uniqueHandle("member");
  const displayName = options.displayName ?? uniqueDisplayName("Member");
  const password = options.password ?? uniquePassword("member");
  const invite = await createInvite(adminClient, email);
  const client = app.client();
  const response = await acceptInvite(client, invite.token, { handle, displayName, password });
  if (response.status !== 201) {
    throw new Error(
      `Invite acceptance for ${email} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  return { invite, client, response, email, handle, displayName, password };
}
