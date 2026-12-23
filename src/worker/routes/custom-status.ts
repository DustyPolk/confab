/** Routes of Custom statuses: everyone's to read, and only the acting Member's own to change. */
import type { CustomStatusListResponse, CustomStatusResponse } from "../../shared/api";
import { validateSetCustomStatusInput } from "../../shared/custom-status";
import {
  MAX_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";

const RATE_LIMITED = "Too many profile changes. Try again later.";

/** GET /api/custom-statuses: everyone's in the Workspace that counts now. */
export async function handleCustomStatusList({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.listCustomStatuses(auth.identity.user.id);
  if (result.status !== "ok") {
    return activeMembershipRequiredResponse();
  }
  const body: CustomStatusListResponse = { customStatuses: result.customStatuses };
  return jsonResponse(body);
}

/** PUT /api/auth/me/custom-status */
export async function handleCustomStatusSet({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const parsed = await readJsonObject(request, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.response;
  }
  const input = validateSetCustomStatusInput(parsed.value);
  if (!input.ok) {
    return validationErrorResponse(input.fields);
  }
  const result = await workspace.setCustomStatus({
    userId: auth.identity.user.id,
    customStatus: input.values,
  });
  switch (result.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds, RATE_LIMITED);
    case "invalid_end":
      return validationErrorResponse({
        endsAt: "A Custom status must end in the future, and at most one year ahead.",
      });
    case "ok": {
      const body: CustomStatusResponse = { customStatus: input.values };
      return jsonResponse(body);
    }
  }
}

/** DELETE /api/auth/me/custom-status */
export async function handleCustomStatusClear({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.clearCustomStatus(auth.identity.user.id);
  switch (result.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds, RATE_LIMITED);
    case "ok": {
      const body: CustomStatusResponse = { customStatus: null };
      return jsonResponse(body);
    }
  }
}
