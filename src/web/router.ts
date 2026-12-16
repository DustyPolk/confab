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

export interface AppRouter {
  pathname: string;
  navigate: (path: string, options?: { replace?: boolean }) => void;
}

/** Minimal History API router: no dependency, no server involvement beyond SPA fallback. */
export function useAppRouter(): AppRouter {
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);

  useEffect(() => {
    const onPopState = (): void => {
      setPathname(window.location.pathname);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const navigate = useCallback((path: string, options?: { replace?: boolean }): void => {
    if (window.location.pathname !== path) {
      if (options?.replace === true) {
        window.history.replaceState(null, "", path);
      } else {
        window.history.pushState(null, "", path);
      }
    }
    setPathname(path);
  }, []);

  return { pathname, navigate };
}
