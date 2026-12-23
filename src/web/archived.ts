/**
 * Whether what is on the screen belongs to an archived Channel, which nobody can change.
 * The server refuses every change; this only keeps the app from offering one.
 */
import { createContext, useContext } from "react";

export interface ArchivedChannel {
  /** Brings the Channel back. Resolves to why it did not work, or null. */
  restore: () => Promise<string | null>;
}

const ArchivedContext = createContext<ArchivedChannel | null>(null);

export const ArchivedProvider = ArchivedContext.Provider;

export function useArchivedChannel(): ArchivedChannel | null {
  return useContext(ArchivedContext);
}

export function useIsArchived(): boolean {
  return useContext(ArchivedContext) !== null;
}
