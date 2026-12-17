/**
 * Consolidated SPA route constants, path builders, and discriminated-union
 * route parser shared by the web router, navigation shell, Worker link
 * builders, and tests.
 */
import { CHANNEL_SLUG_PATTERN } from "./validation";

export const HOME_PATH = "/";
export const SETUP_PATH = "/setup";
export const SIGN_IN_PATH = "/signin";
export const INVITE_PATH = "/invite";
export const RESET_PATH = "/reset";
export const MENTIONS_PATH = "/mentions";
export const CHANNEL_DIRECTORY_PATH = "/channels";
export const DIRECT_MESSAGE_NEW_PATH = "/dm/new";
export const ADMIN_MEMBERS_PATH = "/admin/members";
export const ADMIN_INVITES_PATH = "/admin/invites";
export const ADMIN_WORKSPACE_PATH = "/admin/workspace";

/** Query parameter that deep-links a Conversation route to an open Thread root. */
export const THREAD_QUERY_PARAM = "thread";

const CHANNEL_PATH_PATTERN = /^\/channels\/([^/]+)$/;
const DM_CONVERSATION_PATH_PATTERN = /^\/dm\/([^/]+)$/;

export type DirectMessageRoute =
  | { kind: "new" }
  | { kind: "conversation"; conversationId: string };

export type AppRoute =
  | { kind: "home"; threadRootId: string | null }
  | { kind: "setup" }
  | { kind: "sign_in" }
  | { kind: "invite" }
  | { kind: "reset" }
  | { kind: "mentions" }
  | { kind: "channel_directory" }
  | { kind: "channel"; slug: string; threadRootId: string | null }
  | { kind: "dm_new" }
  | { kind: "dm"; conversationId: string; threadRootId: string | null }
  | { kind: "admin_members" }
  | { kind: "admin_invites" }
  | { kind: "admin_workspace" }
  | { kind: "unknown" };

/** Builds the SPA path for one Channel from its immutable slug. */
export function channelPath(slug: string): string {
  return `${CHANNEL_DIRECTORY_PATH}/${encodeURIComponent(slug)}`;
}

/**
 * Parses a one-Channel pathname into its slug. Returns null for the directory
 * path, nested paths (Threads are an inline panel, not an SPA route), and
 * malformed slugs.
 */
export function parseChannelPath(pathname: string): string | null {
  const match = CHANNEL_PATH_PATTERN.exec(pathname);
  const raw = match?.[1];
  if (raw === undefined) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return CHANNEL_SLUG_PATTERN.test(decoded) ? decoded : null;
}

/** Builds the SPA path for one existing DM Conversation. */
export function dmConversationPath(conversationId: string): string {
  return `/dm/${encodeURIComponent(conversationId)}`;
}

/**
 * Parses a DM pathname. Returns null for non-DM paths, nested paths (Threads
 * are an inline panel, not an SPA route), malformed percent-encoding, and the
 * reserved `new` segment encoded as an ID.
 */
export function parseDirectMessagePath(pathname: string): DirectMessageRoute | null {
  if (pathname === DIRECT_MESSAGE_NEW_PATH) {
    return { kind: "new" };
  }
  const match = DM_CONVERSATION_PATH_PATTERN.exec(pathname);
  const raw = match?.[1];
  if (raw === undefined || raw === "new") {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.includes("/") || decoded === "new") {
    return null;
  }
  return { kind: "conversation", conversationId: decoded };
}

/**
 * Builds a Conversation route path that opens a Thread root directly, used by
 * Reply Mention links and Thread deep links. Existing query parameters are
 * preserved and the `thread` value is URL-encoded.
 */
export function buildConversationThreadPath(
  conversationPath: string,
  rootMessageId: string,
): string {
  const hashIndex = conversationPath.indexOf("#");
  const withoutHash = hashIndex === -1 ? conversationPath : conversationPath.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : conversationPath.slice(hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const base = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const existing =
    queryIndex === -1
      ? []
      : withoutHash
          .slice(queryIndex + 1)
          .split("&")
          .filter((pair) => pair.length > 0 && pair.split("=")[0] !== THREAD_QUERY_PARAM);
  existing.push(`${THREAD_QUERY_PARAM}=${encodeURIComponent(rootMessageId)}`);
  return `${base}?${existing.join("&")}${hash}`;
}

/**
 * Parses the Thread root ID from a location search string (`?thread=...` or
 * `thread=...`). Returns null when the parameter is absent, empty, or blank so
 * malformed deep links fall back to the plain Conversation view.
 */
export function parseThreadRootQuery(search: string): string | null {
  const query = search.startsWith("?") ? search.slice(1) : search;
  if (query.length === 0) {
    return null;
  }
  const value = new URLSearchParams(query).get(THREAD_QUERY_PARAM);
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Parses an SPA pathname and optional search string into a typed route variant. */
export function parseAppRoute(pathname: string, search = ""): AppRoute {
  switch (pathname) {
    case HOME_PATH:
      return { kind: "home", threadRootId: parseThreadRootQuery(search) };
    case SETUP_PATH:
      return { kind: "setup" };
    case SIGN_IN_PATH:
      return { kind: "sign_in" };
    case INVITE_PATH:
      return { kind: "invite" };
    case RESET_PATH:
      return { kind: "reset" };
    case MENTIONS_PATH:
      return { kind: "mentions" };
    case CHANNEL_DIRECTORY_PATH:
      return { kind: "channel_directory" };
    case DIRECT_MESSAGE_NEW_PATH:
      return { kind: "dm_new" };
    case ADMIN_MEMBERS_PATH:
      return { kind: "admin_members" };
    case ADMIN_INVITES_PATH:
      return { kind: "admin_invites" };
    case ADMIN_WORKSPACE_PATH:
      return { kind: "admin_workspace" };
    default: {
      const slug = parseChannelPath(pathname);
      if (slug !== null) {
        return { kind: "channel", slug, threadRootId: parseThreadRootQuery(search) };
      }
      const dm = parseDirectMessagePath(pathname);
      if (dm !== null && dm.kind === "conversation") {
        return {
          kind: "dm",
          conversationId: dm.conversationId,
          threadRootId: parseThreadRootQuery(search),
        };
      }
      return { kind: "unknown" };
    }
  }
}
