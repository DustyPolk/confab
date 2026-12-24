import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";

export {
  ADMIN_INVITES_PATH,
  ADMIN_MEMBERS_PATH,
  ADMIN_WORKSPACE_PATH,
  CHANNEL_DIRECTORY_PATH,
  CONVERSATION_LIST_PATH,
  DIRECT_MESSAGE_NEW_PATH,
  DM_RECIPIENT_QUERY_PARAM,
  FORGOT_PASSWORD_PATH,
  HOME_PATH,
  INVITE_PATH,
  CUSTOM_EMOJI_PATH,
  LATER_PATH,
  SCHEDULED_PATH,
  THREADS_PATH,
  MENTIONS_PATH,
  MESSAGE_QUERY_PARAM,
  REPLY_QUERY_PARAM,
  RESET_PATH,
  SEARCH_PATH,
  SEARCH_QUERY_PARAM,
  SETUP_PATH,
  SIGN_IN_PATH,
  THREAD_QUERY_PARAM,
  buildConversationMessagePath,
  buildConversationThreadPath,
  buildSearchPath,
  channelPath,
  channelNotesPath,
  channelProjectsPath,
  channelWhiteboardsPath,
  dmConversationPath,
  parseAppRoute,
  withChannelSlug,
  parseChannelPath,
  parseDirectMessagePath,
  parseMessageSequenceQuery,
  parseReplyMessageQuery,
  parseSearchRouteQuery,
  parseThreadRootQuery,
  type AppRoute,
  type ConversationMessageLinkTarget,
  type DirectMessageRoute,
  type ProjectViewMode,
} from "../shared/routes";

/**
 * True when an anchor click carries a browser modifier (Cmd/Ctrl/Shift/Alt) or
 * uses a non-primary button (for example middle-click), so SPA link handlers
 * defer to the browser's native open-in-new-tab/window behavior.
 */
export function isModifiedClick(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "button">,
): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0;
}

/** Handles an internal SPA anchor click while preserving browser-native modified clicks. */
export function handleSpaLinkClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
  path: string,
  onNavigate: (path: string) => void,
): void {
  if (isModifiedClick(event)) {
    return;
  }
  event.preventDefault();
  onNavigate(path);
}

export interface AppRouter {
  pathname: string;
  /** Current query string including the leading `?` (empty when absent). */
  search: string;
  navigate: (path: string, options?: { replace?: boolean }) => void;
}

/** The screen that led to the current one, kept in its history entry; null when opened by a link. */
export function previousPathname(): string | null {
  const state: unknown = window.history.state;
  return typeof state === "object" && state !== null && "from" in state && typeof state.from === "string"
    ? state.from
    : null;
}

interface RouterLocation {
  pathname: string;
  search: string;
}

function readLocation(): RouterLocation {
  return { pathname: window.location.pathname, search: window.location.search };
}

/**
 * Resolves a navigation target (which may carry a query string, for example a
 * Thread deep link `?thread=<rootMessageId>`) into its pathname and search.
 */
function resolveNavigationTarget(path: string): RouterLocation {
  const parsed = new URL(path, window.location.origin);
  return { pathname: parsed.pathname, search: parsed.search };
}

/**
 * Minimal History API router: no dependency, no server involvement beyond SPA
 * fallback. Tracks both pathname and search so Conversation routes can carry a
 * Thread deep-link query (`?thread=<rootMessageId>`) and back/forward restores
 * the open Thread context.
 */
export function useAppRouter(): AppRouter {
  const [location, setLocation] = useState<RouterLocation>(() => readLocation());

  useEffect(() => {
    const onPopState = (): void => {
      setLocation(readLocation());
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const navigate = useCallback((path: string, options?: { replace?: boolean }): void => {
    const target = resolveNavigationTarget(path);
    const current = readLocation();
    if (current.pathname !== target.pathname || current.search !== target.search) {
      if (options?.replace === true) {
        window.history.replaceState(window.history.state, "", path);
      } else {
        window.history.pushState({ from: current.pathname }, "", path);
      }
    }
    setLocation(target);
  }, []);

  return { pathname: location.pathname, search: location.search, navigate };
}
