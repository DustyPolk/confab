import { parseOneTimeTokenFromFragment } from "../../src/shared/one-time-token-link";
import type { HttpClient, HttpResponse } from "./http";

export interface CreatePasswordResetResult {
  response: HttpResponse;
  resetUrl: string;
  /** Raw single-use token read from the reset URL fragment; never persisted by helpers. */
  token: string;
}

/**
 * Extracts the raw reset token from a one-time reset URL. Fails loudly when the
 * URL does not carry the token in its fragment (the privacy contract).
 */
export function extractResetToken(resetUrl: string): string {
  const parsed = new URL(resetUrl);
  const token = parseOneTimeTokenFromFragment(parsed.hash);
  if (token === null) {
    throw new Error(`Reset URL does not carry a token in its fragment: ${resetUrl}`);
  }
  return token;
}

/** Creates a password-reset link for a Member through the Admin API and returns its raw token. */
export async function createPasswordReset(
  adminClient: HttpClient,
  userId: string,
): Promise<CreatePasswordResetResult> {
  const response = await adminClient.post(
    `/api/admin/members/${encodeURIComponent(userId)}/password-resets`,
  );
  if (response.status !== 201) {
    throw new Error(
      `Password reset creation for ${userId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ resetUrl?: unknown }>();
  if (typeof body.resetUrl !== "string") {
    throw new Error(`Password reset creation response is missing resetUrl: ${response.bodyText}`);
  }
  return { response, resetUrl: body.resetUrl, token: extractResetToken(body.resetUrl) };
}

/** Submits POST /api/password-resets/inspect with the raw token in the JSON body. */
export function inspectPasswordReset(
  client: HttpClient,
  token: string,
  options: { origin?: string | null } = {},
): Promise<HttpResponse> {
  return client.post("/api/password-resets/inspect", { json: { token }, ...options });
}

/** Submits POST /api/password-resets/accept with the raw token and new password in the JSON body. */
export function acceptPasswordReset(
  client: HttpClient,
  token: string,
  password: string,
  options: { origin?: string | null; extraFields?: Record<string, unknown> } = {},
): Promise<HttpResponse> {
  const { origin, extraFields } = options;
  return client.post("/api/password-resets/accept", {
    json: { ...extraFields, token, password },
    ...(origin === undefined ? {} : { origin }),
  });
}
