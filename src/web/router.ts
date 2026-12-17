import { useCallback, useEffect, useState } from "react";

import { ADMIN_MEMBERS_PATH, ADMIN_WORKSPACE_PATH } from "../shared/admin-routes";
import { CHANNEL_DIRECTORY_PATH, channelPath, parseChannelPath } from "../shared/channel-routes";
import {
  DIRECT_MESSAGE_NEW_PATH,
  dmConversationPath,
  parseDirectMessagePath,
} from "../shared/dm-routes";
import { ADMIN_INVITES_PATH, INVITE_PATH } from "../shared/invite-link";
import { RESET_PATH } from "../shared/reset-link";

export {
  ADMIN_INVITES_PATH,
  ADMIN_MEMBERS_PATH,
  ADMIN_WORKSPACE_PATH,
  CHANNEL_DIRECTORY_PATH,
  DIRECT_MESSAGE_NEW_PATH,
  INVITE_PATH,
  RESET_PATH,
  channelPath,
  dmConversationPath,
  parseChannelPath,
  parseDirectMessagePath,
};
export const HOME_PATH = "/";
export const SETUP_PATH = "/setup";
export const SIGN_IN_PATH = "/signin";
export const MENTIONS_PATH = "/mentions";

export interface AppRouter {
  pathname: string;
  /** Current query string including the leading `?` (empty when absent). */
  search: string;
  navigate: (path: string, options?: { replace?: boolean }) => void;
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
        window.history.replaceState(null, "", path);
      } else {
        window.history.pushState(null, "", path);
      }
    }
    setLocation(target);
  }, []);

  return { pathname: location.pathname, search: location.search, navigate };
}
