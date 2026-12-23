/** Routes of Quiet hours and Pause. Each one is about the acting Member's own, and nobody else's. */
import type { AlertSettingsResponse } from "../../shared/api";
import { isInstant } from "../../shared/page-query";
import { validateQuietHoursInput } from "../../shared/quiet-hours";
import type { AlertSettingsChange } from "../domain/alert-settings";
import {
  MAX_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";

/** GET /api/auth/me/alert-settings */
export async function handleAlertSettingsGet({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const body: AlertSettingsResponse = {
    alertSettings: await workspace.readAlertSettings(auth.identity.user.id),
  };
  return jsonResponse(body);
}

async function change(
  { auth, workspace }: ApiAuthContext,
  wanted: AlertSettingsChange,
): Promise<Response> {
  const result = await workspace.changeAlertSettings({
    userId: auth.identity.user.id,
    change: wanted,
  });
  switch (result.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many changes. Try again later.",
      );
    case "invalid_end":
      return validationErrorResponse({
        until: "A Pause must end in the future, and at most 31 days ahead.",
      });
    case "ok": {
      const body: AlertSettingsResponse = { alertSettings: result.alertSettings };
      return jsonResponse(body);
    }
  }
}

/** PUT /api/auth/me/quiet-hours */
export async function handleQuietHoursSet(context: ApiAuthContext): Promise<Response> {
  const parsed = await readJsonObject(context.request, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.response;
  }
  const input = validateQuietHoursInput(parsed.value);
  return input.ok
    ? change(context, { kind: "quiet_hours", quietHours: input.values })
    : validationErrorResponse(input.fields);
}

/** DELETE /api/auth/me/quiet-hours */
export const handleQuietHoursRemove = (context: ApiAuthContext): Promise<Response> =>
  change(context, { kind: "quiet_hours", quietHours: null });

/** PUT /api/auth/me/pause */
export async function handlePauseStart(context: ApiAuthContext): Promise<Response> {
  const parsed = await readJsonObject(context.request, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.response;
  }
  const { until, ...others } = parsed.value;
  const fields = Object.fromEntries(Object.keys(others).map((key) => [key, "Unsupported field."]));
  if (!isInstant(until)) {
    fields.until = "The end must be an ISO 8601 UTC instant.";
  }
  return Object.keys(fields).length > 0
    ? validationErrorResponse(fields)
    : change(context, { kind: "pause", until: until as string });
}

/** DELETE /api/auth/me/pause: turns alerts on now, also during Quiet hours until those end. */
export const handleAlertsOn = (context: ApiAuthContext): Promise<Response> =>
  change(context, { kind: "alerts_on" });
