import { createContext, useContext } from "react";

/** Cross-cutting app actions menus need that only the shell can perform. */
export interface AppMenuActions {
  /** Opens the existing DM with a Member, or the new-DM composer addressed to them. */
  openDirectMessage: (userId: string) => void;
}

const AppMenuActionsContext = createContext<AppMenuActions | null>(null);

export const AppMenuActionsProvider = AppMenuActionsContext.Provider;

/** Null outside the shell; menus then omit actions that need it. */
export function useAppMenuActions(): AppMenuActions | null {
  return useContext(AppMenuActionsContext);
}
