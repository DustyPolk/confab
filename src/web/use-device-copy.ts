import { useEffect, useRef } from "react";

import type { AuthSessionResponse } from "../shared/api";
import { deviceCopy } from "./device-copy";
import type { Drafts } from "./drafts";
import type { OpenedConversations } from "./opened-conversations";
import type { SidebarSyncStore } from "./sidebar-sync";
import type { WebTransportPort } from "./transport";

/** How long changes to the list wait to be saved. */
const SAVE_DELAY_MS = 500;

/** Keeps the Device copy up to date with what this tab shows. */
export function useDeviceCopy(options: {
  session: AuthSessionResponse;
  sidebarStore: SidebarSyncStore;
  openedConversations: OpenedConversations;
  drafts: Drafts;
  transport: WebTransportPort;
  /** The Conversation that was read from the copy with the shell. */
  savedConversationId: string | null;
}): void {
  const { session, sidebarStore, openedConversations, drafts, transport, savedConversationId } =
    options;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const saveShellSoonRef = useRef<() => void>(() => undefined);

  // After the first paint, so that reading them doesn't hold it up.
  useEffect(() => {
    let left = false;
    const timer = setTimeout(() => {
      void deviceCopy.readOthers(savedConversationId).then((others) => {
        if (left) {
          return;
        }
        openedConversations.restore(others);
        const { conversations, refreshedAt } = sidebarStore.getSnapshot();
        if (conversations !== null && refreshedAt !== null) {
          openedConversations.keepOnly(new Set(conversations.map(({ id }) => id)));
        }
      });
    });
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [openedConversations, savedConversationId, sidebarStore]);

  useEffect(
    () =>
      transport.realtime.subscribe((event) => {
        if (event.type === "conversation.updated") {
          const { conversationId, removed } = event.payload;
          void (removed
            ? deviceCopy.forgetConversation(conversationId)
            : deviceCopy.allowConversation(conversationId));
        }
      }),
    [transport],
  );

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const saveShell = (): void => {
      if (timer === null) {
        return;
      }
      clearTimeout(timer);
      timer = null;
      const { conversations, refreshedAt } = sidebarStore.getSnapshot();
      if (conversations !== null && refreshedAt !== null) {
        void deviceCopy.saveShell({ session: sessionRef.current, conversations, refreshedAt });
      }
    };
    const saveSoon = (): void => {
      timer ??= setTimeout(saveShell, SAVE_DELAY_MS);
    };
    // A phone may end a page that is not on screen without another word.
    const saveNow = (): void => {
      if (document.visibilityState === "hidden") {
        saveShell();
        openedConversations.save();
        drafts.save();
      }
    };
    saveShellSoonRef.current = saveSoon;
    const unsubscribe = sidebarStore.subscribe(saveSoon);
    document.addEventListener("visibilitychange", saveNow);
    window.addEventListener("pagehide", saveNow);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", saveNow);
      window.removeEventListener("pagehide", saveNow);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [drafts, openedConversations, sidebarStore]);

  useEffect(() => {
    saveShellSoonRef.current();
  }, [session]);
}
