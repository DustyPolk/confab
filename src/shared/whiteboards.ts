/**
 * Shared contract for Channel Whiteboards: DTOs, limits, body validators, the
 * realtime payload guard, and the rule that settles two edits of one element.
 *
 * A Whiteboard belongs to exactly one Channel, and Channel membership is its
 * only access boundary (ADR-0003). DMs have no Whiteboards.
 *
 * The drawing is a set of Excalidraw elements. The server treats an element as
 * opaque JSON apart from the fields checked here; the editor owns the rest.
 */
import type { MessageAuthor } from "./api";
import { hasExactKeys } from "./avatar";
import { isAuthor, isCount, isRecord, isText } from "./projects";

export const MAX_WHITEBOARDS_PER_CHANNEL = 50;
export const WHITEBOARD_NAME_MAX_LENGTH = 100;
/** Elements on one Whiteboard, not counting deleted ones. */
export const MAX_WHITEBOARD_ELEMENTS = 5_000;
/** Total stored size of one Whiteboard, in UTF-16 code units of element JSON. */
export const MAX_WHITEBOARD_SIZE = 8 * 1024 * 1024;
/** Largest single element, in UTF-16 code units of its JSON. */
export const MAX_WHITEBOARD_ELEMENT_SIZE = 256 * 1024;
/** Elements in one save request. */
export const MAX_WHITEBOARD_SAVE_ELEMENTS = 500;
/** Body of one save request, in bytes. */
export const MAX_WHITEBOARD_SAVE_BYTES = 1024 * 1024;

/**
 * Element types a Whiteboard stores. Images would need file storage, and
 * embedded web pages are blocked by the Content-Security-Policy.
 */
export const WHITEBOARD_ELEMENT_TYPES = [
  "rectangle",
  "diamond",
  "ellipse",
  "arrow",
  "line",
  "freedraw",
  "text",
  "frame",
] as const;

/** One Excalidraw element with the fields that Confab reads. */
export interface WhiteboardElement {
  readonly id: string;
  readonly type: string;
  /** Grows with every edit of this element. */
  readonly version: number;
  /** Random per edit. Settles two edits that reached the same `version`. */
  readonly versionNonce: number;
  readonly isDeleted: boolean;
  readonly [field: string]: unknown;
}

/** `version` grows with every change to the Whiteboard or its elements. */
export interface Whiteboard {
  id: string;
  conversationId: string;
  name: string;
  createdBy: MessageAuthor;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** Response of GET /api/channels/:channelId/whiteboards (oldest first). */
export interface WhiteboardListResponse {
  whiteboards: Whiteboard[];
}

/** Response of Whiteboard creation and rename. */
export interface WhiteboardResponse {
  whiteboard: Whiteboard;
}

/**
 * Response of GET /api/whiteboards/:whiteboardId. Without `since`, every
 * element that is not deleted. With `since`, the elements that changed after
 * that Whiteboard version, deleted ones included.
 */
export interface WhiteboardDetailResponse {
  whiteboard: Whiteboard;
  elements: WhiteboardElement[];
}

/**
 * Response of POST /api/whiteboards/:whiteboardId/elements. `newer` holds the
 * stored copy of each sent element that lost to an edit already saved.
 */
export interface SaveWhiteboardElementsResponse {
  whiteboard: Whiteboard;
  newer: WhiteboardElement[];
}

export interface DeleteWhiteboardResponse {
  whiteboardId: string;
}

/**
 * `whiteboard.updated`: a Whiteboard was created, renamed, drawn on, or
 * (`whiteboard` null) deleted. Elements are not in the event: whoever has the
 * Whiteboard open fetches what changed since the version they have.
 */
export interface WhiteboardUpdatedPayload {
  conversationId: string;
  whiteboardId: string;
  whiteboard: Whiteboard | null;
}

type Revision = Pick<WhiteboardElement, "version" | "versionNonce">;

/**
 * Whether `candidate` replaces `current`. This is Excalidraw's own rule (the
 * higher version, then the lower nonce), so the server and every editor settle
 * on the same copy without talking to each other.
 */
export function supersedes(candidate: Revision, current: Revision): boolean {
  return (
    candidate.version > current.version ||
    (candidate.version === current.version && candidate.versionNonce < current.versionNonce)
  );
}

type Fields = Record<string, string>;
export type WhiteboardInputResult<T> = { ok: true; values: T } | { ok: false; fields: Fields };

/** Validates `{ name }` for Whiteboard creation and rename. */
export function validateWhiteboardInput(
  raw: Record<string, unknown>,
): WhiteboardInputResult<{ name: string }> {
  const fields: Fields = {};
  for (const key of Object.keys(raw)) {
    if (key !== "name") {
      fields[key] = "Unsupported field.";
    }
  }
  const name = typeof raw.name === "string" ? raw.name.replace(/\s+/gu, " ").trim() : "";
  const length = Array.from(name).length;
  if (length === 0) {
    fields.name = "Whiteboard name is required.";
  } else if (length > WHITEBOARD_NAME_MAX_LENGTH) {
    fields.name = `Whiteboard name must be at most ${WHITEBOARD_NAME_MAX_LENGTH} characters.`;
  } else if (/\p{Cc}/u.test(name)) {
    fields.name = "Whiteboard name must not contain control characters.";
  }
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, values: { name } };
}

function isElementId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/** An element link opens on click, so only web and mail addresses pass. */
function isSafeLink(value: unknown): boolean {
  if (value === undefined || value === null || value === "") {
    return true;
  }
  if (typeof value !== "string" || value.length > 2_048) {
    return false;
  }
  try {
    return ["http:", "https:", "mailto:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** Why `value` cannot be stored as an element, or null when it can. */
export function whiteboardElementProblem(value: unknown): string | null {
  if (!isRecord(value) || !isElementId(value.id)) {
    return "Each element needs a valid id.";
  }
  if (!(WHITEBOARD_ELEMENT_TYPES as readonly unknown[]).includes(value.type)) {
    return "Whiteboards do not support this kind of element.";
  }
  if (
    !Number.isSafeInteger(value.version) ||
    (value.version as number) < 1 ||
    !Number.isSafeInteger(value.versionNonce) ||
    typeof value.isDeleted !== "boolean" ||
    !["x", "y", "width", "height"].every((key) => Number.isFinite(value[key]))
  ) {
    return "An element is not in the expected format.";
  }
  if (!isSafeLink(value.link)) {
    return "Links on a whiteboard must be web or email addresses.";
  }
  return null;
}

/** Validates `{ elements }` for a save. */
export function validateSaveElementsInput(
  raw: Record<string, unknown>,
): WhiteboardInputResult<{ elements: WhiteboardElement[] }> {
  const reject = (message: string) => ({ ok: false, fields: { elements: message } }) as const;
  const { elements } = raw;
  if (!hasExactKeys(raw, ["elements"]) || !Array.isArray(elements) || elements.length === 0) {
    return reject("Send a list of elements.");
  }
  if (elements.length > MAX_WHITEBOARD_SAVE_ELEMENTS) {
    return reject(`Send at most ${MAX_WHITEBOARD_SAVE_ELEMENTS} elements at once.`);
  }
  const ids = new Set<string>();
  for (const element of elements as unknown[]) {
    const problem = whiteboardElementProblem(element);
    if (problem !== null) {
      return reject(problem);
    }
    ids.add((element as WhiteboardElement).id);
  }
  return ids.size === elements.length
    ? { ok: true, values: { elements: elements as WhiteboardElement[] } }
    : reject("An element is listed twice.");
}

const WHITEBOARD_KEYS = [
  "conversationId",
  "createdAt",
  "createdBy",
  "id",
  "name",
  "updatedAt",
  "version",
] as const;

function isWhiteboard(value: unknown): value is Whiteboard {
  return (
    isRecord(value) &&
    hasExactKeys(value, WHITEBOARD_KEYS) &&
    isText(value.id) &&
    isText(value.conversationId) &&
    isText(value.name) &&
    isAuthor(value.createdBy) &&
    isText(value.createdAt) &&
    isText(value.updatedAt) &&
    isCount(value.version)
  );
}

export function isWhiteboardUpdatedPayload(value: unknown): value is WhiteboardUpdatedPayload {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["conversationId", "whiteboard", "whiteboardId"]) &&
    isText(value.conversationId) &&
    isText(value.whiteboardId) &&
    (value.whiteboard === null ||
      (isWhiteboard(value.whiteboard) &&
        value.whiteboard.id === value.whiteboardId &&
        value.whiteboard.conversationId === value.conversationId))
  );
}
