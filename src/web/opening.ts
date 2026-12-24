/**
 * Opening Confab with one request. Asking and applying are separate steps, so
 * that something else can be on screen while the answer is on its way.
 */
import type { OpenedConfab, OpeningResponse } from "../shared/api";
import { formatSequenceCursor } from "../shared/messages";
import { isConversationRoute, parseAppRoute } from "../shared/routes";
import { requestJsonNow, TWO_FACTOR_PATH } from "./api";
import { dropOpeningAnswers, keepOpeningAnswer } from "./opening-answers";

/** An address in Confab: its path and query string. */
export interface OpeningAddress {
  readonly pathname: string;
  readonly search: string;
}

/** GET /api/opening — who is signed in, if anyone, and what the screen at this address needs. */
export function requestOpening(
  { pathname, search }: OpeningAddress,
  signal?: AbortSignal,
): Promise<OpeningResponse> {
  // Other addresses need nothing more, and may hold what someone searched for.
  const query = isConversationRoute(parseAppRoute(pathname, search))
    ? `?${new URLSearchParams({ at: `${pathname}${search}` }).toString()}`
    : "";
  return requestJsonNow<OpeningResponse>(`/api/opening${query}`, { method: "GET", signal });
}

/**
 * Lets the screens that open next take their part of the answer instead of
 * requesting it. The paths are the ones that `api.ts` requests.
 */
export function applyOpening({ pathname, search }: OpeningAddress, opened: OpenedConfab): void {
  dropOpeningAnswers();
  keepOpeningAnswer("/api/conversations", opened.conversations);
  keepOpeningAnswer("/api/auth/me/admin-reset", { reset: opened.session.adminReset ?? null });
  keepOpeningAnswer(TWO_FACTOR_PATH, opened.twoFactor);
  keepOpeningAnswer("/api/later/ids", opened.laterIds);
  keepOpeningAnswer("/api/scheduled-messages/counts", opened.scheduledMessageCounts);
  keepOpeningAnswer("/api/custom-statuses", opened.customStatuses);
  keepOpeningAnswer("/api/custom-emoji", opened.customEmoji);
  keepOpeningAnswer("/api/auth/me/alert-settings", opened.alertSettings);
  if (opened.channels !== null) {
    keepOpeningAnswer("/api/channels", opened.channels);
  }
  const { conversation } = opened;
  const route = parseAppRoute(pathname, search);
  if (conversation === null || !isConversationRoute(route)) {
    return;
  }
  const id = encodeURIComponent(conversation.id);
  keepOpeningAnswer(`/api/conversations/${id}/pins`, conversation.pins);
  keepOpeningAnswer(
    route.kind === "dm" ? "/api/members" : `/api/channels/${id}/members`,
    conversation.members,
  );
  if (!("messageSequence" in route)) {
    return;
  }
  if (conversation.messages !== null) {
    const window =
      route.messageSequence === null ? "" : `?around=${formatSequenceCursor(route.messageSequence)}`;
    keepOpeningAnswer(`/api/conversations/${id}/messages${window}`, conversation.messages);
  }
  if (conversation.thread !== null && route.threadRootId !== null) {
    const rootId = encodeURIComponent(route.threadRootId);
    keepOpeningAnswer(`/api/conversations/${id}/threads/${rootId}`, conversation.thread);
  }
}
