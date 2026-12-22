/**
 * Refusals shared by the routes of every kind of Channel content.
 */
import type { AccessFailure, RateLimited } from "../domain/channel-content";
import {
  activeMembershipRequiredResponse,
  channelMemberRequiredResponse,
  conversationAccessErrorResponse,
  errorResponse,
  rateLimitedResponse,
} from "../http";

type ContentNoun = "Project" | "Whiteboard" | "Note";

function throttledResponse(noun: ContentNoun, { retryAfterSeconds }: RateLimited): Response {
  return rateLimitedResponse(retryAfterSeconds, `Too many ${noun} changes. Try again shortly.`);
}

/** Why a Channel's content could not be listed, or something new created in it. */
export function channelRefusal(noun: ContentNoun, failure: AccessFailure | RateLimited): Response {
  return failure.status === "rate_limited"
    ? throttledResponse(noun, failure)
    : conversationAccessErrorResponse(failure.status);
}

/**
 * Why a request for one item, by its ID, was refused. One in a private Channel the
 * caller cannot see answers exactly like one that does not exist. A Task has its own
 * ID, and is otherwise part of its Project.
 */
export function itemRefusal(
  noun: ContentNoun | "Task",
  failure: AccessFailure | RateLimited,
): Response {
  switch (failure.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "member_required":
      return channelMemberRequiredResponse();
    case "not_found":
      return errorResponse(404, `${noun.toLowerCase()}_not_found`, `${noun} not found.`);
    case "rate_limited":
      return throttledResponse(noun === "Task" ? "Project" : noun, failure);
  }
}
