/** Opening Confab with one request (`/api/opening`). */
import type { OpeningResponse } from "../../shared/api";
import { parseAppRoute } from "../../shared/routes";
import { readSessionDevice } from "../auth/device";
import { toAuthSessionResponse } from "../auth/presentation";
import { buildSessionCookie, readSessionToken } from "../auth/session";
import { resolveCookieSecure } from "../config";
import { getWorkspace, jsonResponse, type ApiPublicContext } from "../http";
import { isEmailEnabled } from "../mail";
import { hashSessionToken } from "../security/tokens";

/**
 * GET /api/opening?at=<address> — whether setup is still required and whether
 * email is on, and for a Member with an active session also what the screen at
 * that address needs. Public, because everyone who opens Confab asks it first:
 * without a session it says no more than GET /api/setup. Like GET /api/auth/me
 * it re-issues the session cookie.
 */
export async function handleOpening({ request, env, ctx }: ApiPublicContext): Promise<Response> {
  const at = new URL(request.url).searchParams.get("at") ?? "";
  const queryIndex = at.indexOf("?");
  const pathname = queryIndex === -1 ? at : at.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : at.slice(queryIndex);

  const cookieOptions = { secure: resolveCookieSecure(env) };
  const token = readSessionToken(request, cookieOptions);
  const { setupRequired, mark, opened } = await getWorkspace(ctx).openConfab({
    tokenHash: token === null ? null : await hashSessionToken(token),
    device: readSessionDevice(request),
    route: parseAppRoute(pathname, search),
  });

  const status = { setupRequired, emailEnabled: isEmailEnabled(env) };
  if (opened === null || token === null) {
    return jsonResponse({ ...status, opened: null } satisfies OpeningResponse);
  }
  const { session, adminReset, ...rest } = opened;
  const body: OpeningResponse = {
    ...status,
    opened: {
      mark,
      keepsDeviceCopy: session.keepsDeviceCopy,
      session: { ...toAuthSessionResponse(session.identity, env), adminReset },
      ...rest,
    },
  };
  return jsonResponse(body, {
    headers: {
      "set-cookie": buildSessionCookie({ token, createdAt: session.sessionCreatedAt }, cookieOptions),
    },
  });
}
