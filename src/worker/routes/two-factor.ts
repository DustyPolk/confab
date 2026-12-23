/**
 * Two-factor sign-in: turning it on and off, and what a Member's devices show
 * about it. Signing in with it is part of POST /api/auth/login (`routes/auth.ts`).
 */
import type {
  ConfirmTwoFactorResponse,
  DismissTwoFactorNoticesResponse,
  SecondStepCode,
  StartTwoFactorResponse,
  TurnOffTwoFactorResponse,
  TwoFactorState,
} from "../../shared/two-factor";
import { parseSecondStepCode } from "../../shared/two-factor";
import { validateTwoFactorCode, validateTwoFactorPassword } from "../../shared/validation";
import type { SecondStepProof } from "../domain/two-factor";
import {
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  unauthenticatedResponse,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { verifyPassword } from "../security/password";
import {
  generateAuthenticatorSecret,
  generateRecoveryCodes,
  hashRecoveryCode,
  matchAuthenticatorCode,
} from "../security/two-factor";

export const TOO_MANY_CODES_MESSAGE =
  "Too many codes tried. Use a recovery code, or try again later.";

/** The same for a wrong code, an old one, and one that was used before. */
export function wrongCodeResponse(status: 401 | 403): Response {
  const message = "That code didn’t work. Each code works once, so wait for the next one.";
  return errorResponse(status, "two_factor_wrong_code", message, undefined, { code: message });
}

export function wrongPasswordResponse(): Response {
  const message = "Password is incorrect.";
  return errorResponse(403, "invalid_current_password", message, undefined, { password: message });
}

function tooManyPasswordsResponse(retryAfterSeconds: number): Response {
  return rateLimitedResponse(retryAfterSeconds, "Too many password attempts. Try again later.");
}

/**
 * Checks a code as far as the Worker can. `secret` is null while two-factor
 * sign-in is off. Whether the proof counts is for the Workspace DO to decide.
 */
export async function proveSecondStep(
  code: SecondStepCode | null,
  secret: string | null,
): Promise<SecondStepProof | null> {
  if (code === null || secret === null) {
    return null;
  }
  return code.kind === "app"
    ? { kind: "app", secret, step: await matchAuthenticatorCode(secret, code.code) }
    : { kind: "recovery", codeHash: await hashRecoveryCode(code.code) };
}

const sessionOf = ({ auth }: Pick<ApiAuthContext, "auth">) => ({
  userId: auth.identity.user.id,
  sessionId: auth.sessionId,
});

/** Counts one password guess, and checks the password and the code as far as the Worker can. */
export async function proveIdentity(
  { auth, workspace }: ApiAuthContext,
  { password, code }: { password: string; code: SecondStepCode | null },
): Promise<
  | {
      ok: true;
      verified: {
        userId: string;
        sessionId: string;
        expectedPasswordHash: string;
        proof: SecondStepProof | null;
      };
    }
  | { ok: false; response: Response }
> {
  const session = sessionOf({ auth });
  const begun = await workspace.beginTwoFactorChange(session);
  if (begun.status === "unauthenticated") {
    return { ok: false, response: unauthenticatedResponse() };
  }
  if (begun.status === "rate_limited") {
    return { ok: false, response: tooManyPasswordsResponse(begun.retryAfterSeconds) };
  }
  if (!(await verifyPassword(password, begun.passwordHash))) {
    return { ok: false, response: wrongPasswordResponse() };
  }
  return {
    ok: true,
    verified: {
      ...session,
      expectedPasswordHash: begun.passwordHash,
      proof: await proveSecondStep(code, begun.secret),
    },
  };
}

/** GET /api/auth/me/two-factor — whether it is on, and what this device should show. */
export async function handleTwoFactorGet({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const body: TwoFactorState = await workspace.readTwoFactorState(sessionOf({ auth }));
  return jsonResponse(body);
}

/**
 * POST /api/auth/me/two-factor — checks the password and answers with a new key for
 * the authenticator app. Nothing is on until this session confirms it with a code.
 */
export async function handleTwoFactorStart({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateTwoFactorPassword(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const session = sessionOf({ auth });
  const begun = await workspace.beginTwoFactorChange(session);
  if (begun.status === "unauthenticated") {
    return unauthenticatedResponse();
  }
  if (begun.status === "rate_limited") {
    return tooManyPasswordsResponse(begun.retryAfterSeconds);
  }
  if (!(await verifyPassword(validation.password, begun.passwordHash))) {
    return wrongPasswordResponse();
  }
  const secret = generateAuthenticatorSecret();
  const result = await workspace.startTwoFactor({
    ...session,
    expectedPasswordHash: begun.passwordHash,
    secret,
  });
  switch (result.status) {
    case "started":
      return jsonResponse({ secret } satisfies StartTwoFactorResponse);
    case "already_on":
      return errorResponse(409, "two_factor_already_on", "Two-factor sign-in is already on.");
    case "invalid_current_password":
      return wrongPasswordResponse();
    case "unauthenticated":
      return unauthenticatedResponse();
  }
}

function setupExpiredResponse(): Response {
  return errorResponse(409, "two_factor_setup_expired", "This took too long. Start again.");
}

/**
 * POST /api/auth/me/two-factor/confirm — turns it on once a code shows that the app
 * has the key, and answers with the recovery codes, which are never shown again.
 */
export async function handleTwoFactorConfirm({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const code = parseSecondStepCode(body.value.code);
  if (code?.kind !== "app") {
    return validationErrorResponse({ code: "Enter the 6-digit code from your app." });
  }
  const session = sessionOf({ auth });
  const begun = await workspace.beginTwoFactorConfirm(session);
  if (begun.status === "rate_limited") {
    return rateLimitedResponse(begun.retryAfterSeconds, "Too many codes tried. Try again later.");
  }
  if (begun.status === "setup_expired") {
    return setupExpiredResponse();
  }
  const step = await matchAuthenticatorCode(begun.secret, code.code);
  if (step === null) {
    return wrongCodeResponse(403);
  }
  const recoveryCodes = generateRecoveryCodes();
  const result = await workspace.confirmTwoFactor({
    ...session,
    secret: begun.secret,
    step,
    recoveryCodeHashes: await Promise.all(
      recoveryCodes.map((shown) => hashRecoveryCode(parseSecondStepCode(shown)!.code)),
    ),
  });
  switch (result.status) {
    case "turned_on":
      return jsonResponse({ recoveryCodes } satisfies ConfirmTwoFactorResponse);
    case "setup_expired":
      return setupExpiredResponse();
    case "unauthenticated":
      return unauthenticatedResponse();
  }
}

/** POST /api/auth/me/two-factor/off — turns it off, with the password and either kind of code. */
export async function handleTwoFactorOff(context: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(context.request);
  if (!body.ok) {
    return body.response;
  }
  const password = validateTwoFactorPassword(body.value);
  const code = validateTwoFactorCode(body.value);
  if (!password.ok || !code.ok) {
    return validationErrorResponse({
      ...(password.ok ? {} : password.fields),
      ...(code.ok ? {} : code.fields),
    });
  }
  const identity = await proveIdentity(context, { password: password.password, code: code.code });
  if (!identity.ok) {
    return identity.response;
  }
  const result = await context.workspace.turnOffTwoFactor(identity.verified);
  switch (result.status) {
    case "turned_off":
      return jsonResponse({ turnedOff: true } satisfies TurnOffTwoFactorResponse);
    case "not_on":
      return errorResponse(409, "two_factor_not_on", "Two-factor sign-in is already off.");
    case "missing":
    case "wrong":
      return wrongCodeResponse(403);
    case "invalid_current_password":
      return wrongPasswordResponse();
    case "unauthenticated":
      return unauthenticatedResponse();
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds, TOO_MANY_CODES_MESSAGE);
  }
}

/** POST /api/auth/me/two-factor/notices — this device has shown the notices up to `lastSeenId`. */
export async function handleTwoFactorNoticesDismiss({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const { lastSeenId } = body.value;
  if (typeof lastSeenId !== "number" || !Number.isSafeInteger(lastSeenId) || lastSeenId < 1) {
    return validationErrorResponse({ lastSeenId: "Must be a notice's id." });
  }
  const result = await workspace.dismissTwoFactorNotices({ ...sessionOf({ auth }), lastSeenId });
  return result.status === "rate_limited"
    ? rateLimitedResponse(result.retryAfterSeconds, "Too many changes. Try again later.")
    : jsonResponse({ dismissed: true } satisfies DismissTwoFactorNoticesResponse);
}
