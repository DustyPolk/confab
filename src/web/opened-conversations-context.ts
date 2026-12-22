import { createContext, useContext } from "react";

import type { OpenedConversations } from "./opened-conversations";

const OpenedConversationsContext = createContext<OpenedConversations | null>(null);

export const OpenedConversationsProvider = OpenedConversationsContext.Provider;

/** The Conversations that the signed-in shell keeps in memory. */
export function useOpenedConversations(): OpenedConversations {
  const opened = useContext(OpenedConversationsContext);
  if (opened === null) {
    throw new Error("Conversations can only be opened inside the shell.");
  }
  return opened;
}
