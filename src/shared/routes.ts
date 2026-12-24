/**
 * Consolidated SPA route constants, path builders, and discriminated-union
 * route parser shared by the web router, navigation shell, Worker link
 * builders, and tests.
 */
import { formatSequenceCursor, parseSequenceCursor } from "./messages";
import { CHANNEL_SLUG_PATTERN } from "./validation";

export const HOME_PATH = "/";
/** The list of Conversations as its own screen, on phones. */
export const CONVERSATION_LIST_PATH = "/home";
export const SETUP_PATH = "/setup";
export const SIGN_IN_PATH = "/signin";
export const INVITE_PATH = "/invite";
export const RESET_PATH = "/reset";
export const FORGOT_PASSWORD_PATH = "/forgot-password";
export const MENTIONS_PATH = "/mentions";
/** The Threads that the Member takes part in. */
export const THREADS_PATH = "/threads";
export const LATER_PATH = "/later";
export const SCHEDULED_PATH = "/scheduled";
/** Everyone's Custom emoji, and where one is added. */
export const CUSTOM_EMOJI_PATH = "/emoji";
export const SEARCH_PATH = "/search";
export const CHANNEL_DIRECTORY_PATH = "/channels";
export const DIRECT_MESSAGE_NEW_PATH = "/dm/new";
export const ADMIN_MEMBERS_PATH = "/admin/members";
export const ADMIN_INVITES_PATH = "/admin/invites";
export const ADMIN_WORKSPACE_PATH = "/admin/workspace";

/** Query parameter that deep-links a Conversation route to an open Thread root. */
export const THREAD_QUERY_PARAM = "thread";
/** Query parameter that anchors a Conversation route around a target Message sequence. */
export const MESSAGE_QUERY_PARAM = "message";
/** Query parameter on `/dm/new` that preselects the recipient by User ID. */
export const DM_RECIPIENT_QUERY_PARAM = "to";
/** Query parameter that highlights a specific Reply inside an opened Thread panel. */
export const REPLY_QUERY_PARAM = "reply";
/** Query parameter carrying the Search query string on `/search`. */
export const SEARCH_QUERY_PARAM = "q";

/** Query parameter that picks how an open Project is shown (`?view=board`, `?view=charts`). */
export const PROJECT_VIEW_QUERY_PARAM = "view";
/** Query parameter with the ID of the Task that is open beside its Project. */
export const TASK_QUERY_PARAM = "task";

const CHANNEL_PATH_PATTERN = /^\/channels\/([^/]+)$/;
const CHANNEL_PROJECTS_PATH_PATTERN = /^(\/channels\/[^/]+)\/projects(?:\/([A-Za-z0-9_-]+))?$/;
const CHANNEL_WHITEBOARDS_PATH_PATTERN =
  /^(\/channels\/[^/]+)\/whiteboards(?:\/([A-Za-z0-9_-]+))?$/;
const CHANNEL_NOTES_PATH_PATTERN = /^(\/channels\/[^/]+)\/notes(?:\/([A-Za-z0-9_-]+))?$/;
const DM_CONVERSATION_PATH_PATTERN = /^\/dm\/([^/]+)$/;

export type DirectMessageRoute =
  | { kind: "new" }
  | { kind: "conversation"; conversationId: string };

/** How an open Project is shown. The table is the default. */
export type ProjectViewMode = "table" | "board" | "charts";

export type AppRoute =
  | {
      kind: "home";
      threadRootId: string | null;
      messageSequence: number | null;
      replyMessageId: string | null;
    }
  | { kind: "conversation_list" }
  | { kind: "setup" }
  | { kind: "sign_in" }
  | { kind: "invite" }
  | { kind: "reset" }
  | { kind: "forgot_password" }
  | { kind: "mentions" }
  | { kind: "threads" }
  | { kind: "later" }
  | { kind: "scheduled" }
  | { kind: "custom_emoji" }
  | { kind: "search"; query: string }
  | { kind: "channel_directory" }
  | {
      kind: "channel";
      slug: string;
      threadRootId: string | null;
      messageSequence: number | null;
      replyMessageId: string | null;
    }
  | {
      kind: "channel_projects";
      slug: string;
      projectId: string | null;
      view: ProjectViewMode;
      taskId: string | null;
    }
  | { kind: "channel_whiteboards"; slug: string; whiteboardId: string | null }
  | { kind: "channel_notes"; slug: string; noteId: string | null }
  | { kind: "dm_new" }
  | {
      kind: "dm";
      conversationId: string;
      threadRootId: string | null;
      messageSequence: number | null;
      replyMessageId: string | null;
    }
  | { kind: "admin_members" }
  | { kind: "admin_invites" }
  | { kind: "admin_workspace" }
  | { kind: "unknown" };

/** The routes that show a Conversation, or something in one. */
export type ConversationRoute = Extract<
  AppRoute,
  { kind: "home" | "channel" | "channel_projects" | "channel_whiteboards" | "channel_notes" | "dm" }
>;

export function isConversationRoute(route: AppRoute): route is ConversationRoute {
  switch (route.kind) {
    case "home":
    case "channel":
    case "channel_projects":
    case "channel_whiteboards":
    case "channel_notes":
    case "dm":
      return true;
    default:
      return false;
  }
}

/** Builds the SPA path for one Channel. */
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

/** The same page of a Channel, under another name of it. */
export function withChannelSlug(pathname: string, slug: string): string {
  const [, directory, , ...rest] = pathname.split("/");
  return ["", directory, encodeURIComponent(slug), ...rest].join("/");
}

/** Builds the SPA path for a Channel's Notes, or for one of them. */
export function channelNotesPath(slug: string, noteId?: string): string {
  const base = `${channelPath(slug)}/notes`;
  return noteId === undefined ? base : `${base}/${encodeURIComponent(noteId)}`;
}

/** Builds the SPA path for a Channel's Whiteboards, or for one of them. */
export function channelWhiteboardsPath(slug: string, whiteboardId?: string): string {
  const base = `${channelPath(slug)}/whiteboards`;
  return whiteboardId === undefined ? base : `${base}/${encodeURIComponent(whiteboardId)}`;
}

/** Builds the SPA path for a Channel's Projects, or for one of them. */
export function channelProjectsPath(
  slug: string,
  projectId?: string,
  view: ProjectViewMode = "table",
  taskId: string | null = null,
): string {
  const base = `${channelPath(slug)}/projects`;
  if (projectId === undefined) {
    return base;
  }
  const params = new URLSearchParams();
  if (view !== "table") {
    params.set(PROJECT_VIEW_QUERY_PARAM, view);
  }
  if (taskId !== null) {
    params.set(TASK_QUERY_PARAM, taskId);
  }
  const query = params.toString();
  return `${base}/${encodeURIComponent(projectId)}${query === "" ? "" : `?${query}`}`;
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

/**
 * Builds the SPA path for `/search`, optionally encoding an initial query
 * string in `?q=`.
 */
export function buildSearchPath(query?: string): string {
  const trimmed = query?.trim() ?? "";
  if (trimmed.length === 0) {
    return SEARCH_PATH;
  }
  const params = new URLSearchParams();
  params.set(SEARCH_QUERY_PARAM, trimmed);
  return `${SEARCH_PATH}?${params.toString()}`;
}

export interface ConversationMessageLinkTarget {
  /** Optional sequence of the target root Message (`?message=<seq>`). */
  readonly sequence?: number | null;
  /** Optional Thread root ID (`?thread=<rootId>`). */
  readonly threadRootId?: string | null;
  /** Optional Reply Message ID (`?reply=<replyId>`). */
  readonly replyId?: string | null;
}

/**
 * Builds a Conversation route path carrying any combination of `message`,
 * `thread`, and `reply` deep-link parameters while preserving unrelated query
 * parameters and any URL fragment. Existing `message`, `thread`, and `reply`
 * parameters are replaced cleanly (or removed when omitted/null).
 */
export function buildConversationMessagePath(
  conversationPath: string,
  target: ConversationMessageLinkTarget,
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
          .filter((pair) => {
            if (pair.length === 0) {
              return false;
            }
            const key = pair.split("=")[0];
            return (
              key !== MESSAGE_QUERY_PARAM &&
              key !== THREAD_QUERY_PARAM &&
              key !== REPLY_QUERY_PARAM
            );
          });
  if (
    target.sequence !== undefined &&
    target.sequence !== null &&
    Number.isSafeInteger(target.sequence) &&
    target.sequence >= 1
  ) {
    existing.push(
      `${MESSAGE_QUERY_PARAM}=${encodeURIComponent(formatSequenceCursor(target.sequence))}`,
    );
  }
  const threadRootId = target.threadRootId?.trim() ?? "";
  if (threadRootId.length > 0) {
    existing.push(`${THREAD_QUERY_PARAM}=${encodeURIComponent(threadRootId)}`);
  }
  const replyId = target.replyId?.trim() ?? "";
  if (replyId.length > 0) {
    existing.push(`${REPLY_QUERY_PARAM}=${encodeURIComponent(replyId)}`);
  }
  const querySuffix = existing.length > 0 ? `?${existing.join("&")}` : "";
  return `${base}${querySuffix}${hash}`;
}

/**
 * Parses a positive Message sequence from a location search string
 * (`?message=<seq>` or `message=<seq>`). Returns null when absent or invalid.
 */
export function parseMessageSequenceQuery(search: string): number | null {
  const query = search.startsWith("?") ? search.slice(1) : search;
  if (query.length === 0) {
    return null;
  }
  const value = new URLSearchParams(query).get(MESSAGE_QUERY_PARAM);
  if (value === null) {
    return null;
  }
  return parseSequenceCursor(value);
}

/**
 * Parses the Thread Reply ID from a location search string (`?reply=...` or
 * `reply=...`). Returns null when absent or blank.
 */
export function parseReplyMessageQuery(search: string): string | null {
  const query = search.startsWith("?") ? search.slice(1) : search;
  if (query.length === 0) {
    return null;
  }
  const value = new URLSearchParams(query).get(REPLY_QUERY_PARAM);
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Parses the `?q=` query string on `/search`, returning `""` when absent. */
export function parseSearchRouteQuery(search: string): string {
  const query = search.startsWith("?") ? search.slice(1) : search;
  if (query.length === 0) {
    return "";
  }
  return new URLSearchParams(query).get(SEARCH_QUERY_PARAM) ?? "";
}

/** Parses an SPA pathname and optional search string into a typed route variant. */
export function parseAppRoute(pathname: string, search = ""): AppRoute {
  switch (pathname) {
    case HOME_PATH:
      return {
        kind: "home",
        threadRootId: parseThreadRootQuery(search),
        messageSequence: parseMessageSequenceQuery(search),
        replyMessageId: parseReplyMessageQuery(search),
      };
    case CONVERSATION_LIST_PATH:
      return { kind: "conversation_list" };
    case SETUP_PATH:
      return { kind: "setup" };
    case SIGN_IN_PATH:
      return { kind: "sign_in" };
    case INVITE_PATH:
      return { kind: "invite" };
    case RESET_PATH:
      return { kind: "reset" };
    case FORGOT_PASSWORD_PATH:
      return { kind: "forgot_password" };
    case MENTIONS_PATH:
      return { kind: "mentions" };
    case THREADS_PATH:
      return { kind: "threads" };
    case LATER_PATH:
      return { kind: "later" };
    case SCHEDULED_PATH:
      return { kind: "scheduled" };
    case CUSTOM_EMOJI_PATH:
      return { kind: "custom_emoji" };
    case SEARCH_PATH:
      return { kind: "search", query: parseSearchRouteQuery(search) };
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
        return {
          kind: "channel",
          slug,
          threadRootId: parseThreadRootQuery(search),
          messageSequence: parseMessageSequenceQuery(search),
          replyMessageId: parseReplyMessageQuery(search),
        };
      }
      const projects = CHANNEL_PROJECTS_PATH_PATTERN.exec(pathname);
      const projectsSlug = projects === null ? null : parseChannelPath(projects[1]!);
      if (projectsSlug !== null) {
        const params = new URLSearchParams(search);
        const view = params.get(PROJECT_VIEW_QUERY_PARAM);
        return {
          kind: "channel_projects",
          slug: projectsSlug,
          projectId: projects?.[2] ?? null,
          view: view === "board" || view === "charts" ? view : "table",
          taskId: params.get(TASK_QUERY_PARAM) || null,
        };
      }
      const whiteboards = CHANNEL_WHITEBOARDS_PATH_PATTERN.exec(pathname);
      const whiteboardsSlug = whiteboards === null ? null : parseChannelPath(whiteboards[1]!);
      if (whiteboardsSlug !== null) {
        return {
          kind: "channel_whiteboards",
          slug: whiteboardsSlug,
          whiteboardId: whiteboards?.[2] ?? null,
        };
      }
      const notes = CHANNEL_NOTES_PATH_PATTERN.exec(pathname);
      const notesSlug = notes === null ? null : parseChannelPath(notes[1]!);
      if (notesSlug !== null) {
        return { kind: "channel_notes", slug: notesSlug, noteId: notes?.[2] ?? null };
      }
      const dm = parseDirectMessagePath(pathname);
      if (dm !== null && dm.kind === "conversation") {
        return {
          kind: "dm",
          conversationId: dm.conversationId,
          threadRootId: parseThreadRootQuery(search),
          messageSequence: parseMessageSequenceQuery(search),
          replyMessageId: parseReplyMessageQuery(search),
        };
      }
      return { kind: "unknown" };
    }
  }
}
