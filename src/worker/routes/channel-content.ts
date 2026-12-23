/**
 * Refusals shared by the routes of every kind of Channel content.
 */
import { MAX_NOTES_PER_CHANNEL } from "../../shared/notes";
import { MAX_PROJECTS_PER_CHANNEL } from "../../shared/projects";
import { MAX_WHITEBOARDS_PER_CHANNEL } from "../../shared/whiteboards";
import type { AccessFailure, Archived, RateLimited } from "../domain/channel-content";
import {
  activeMembershipRequiredResponse,
  channelArchivedResponse,
  channelMemberRequiredResponse,
  conversationAccessErrorResponse,
  errorResponse,
  rateLimitedResponse,
} from "../http";

const LIMIT_PER_CHANNEL = {
  Project: MAX_PROJECTS_PER_CHANNEL,
  Whiteboard: MAX_WHITEBOARDS_PER_CHANNEL,
  Note: MAX_NOTES_PER_CHANNEL,
};
type ContentNoun = keyof typeof LIMIT_PER_CHANNEL;

function throttledResponse(noun: ContentNoun, { retryAfterSeconds }: RateLimited): Response {
  return rateLimitedResponse(retryAfterSeconds, `Too many ${noun} changes. Try again shortly.`);
}

/** Why a Channel's content could not be listed, or something new created in it. */
export function channelRefusal(
  noun: ContentNoun,
  failure: AccessFailure | RateLimited | Archived | { status: "limit_reached" },
): Response {
  switch (failure.status) {
    case "rate_limited":
      return throttledResponse(noun, failure);
    case "limit_reached":
      return errorResponse(
        422,
        `${noun.toLowerCase()}_limit_reached`,
        `A Channel can have at most ${LIMIT_PER_CHANNEL[noun]} ${noun}s.`,
      );
    default:
      return conversationAccessErrorResponse(failure.status);
  }
}

/**
 * Why a request for one item, by its ID, was refused. One in a private Channel the
 * caller cannot see answers exactly like one that does not exist. A Task has its own
 * ID, and is otherwise part of its Project.
 */
export function itemRefusal(
  noun: ContentNoun | "Task",
  failure: AccessFailure | RateLimited | Archived | { status: "not_allowed" },
): Response {
  switch (failure.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "member_required":
      return channelMemberRequiredResponse();
    case "archived":
      return channelArchivedResponse();
    case "not_found":
      return errorResponse(404, `${noun.toLowerCase()}_not_found`, `${noun} not found.`);
    case "not_allowed":
      return errorResponse(
        403,
        `${noun.toLowerCase()}_delete_forbidden`,
        `Only the Member who created this ${noun}, or an Admin in a public Channel, can delete it.`,
      );
    case "rate_limited":
      return throttledResponse(noun === "Task" ? "Project" : noun, failure);
  }
}
