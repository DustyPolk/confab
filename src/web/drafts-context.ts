import { createContext, useContext } from "react";

import type { Drafts } from "./drafts";

const DraftsContext = createContext<Drafts | null>(null);

export const DraftsProvider = DraftsContext.Provider;

/** The Drafts that the signed-in shell keeps. */
export function useDrafts(): Drafts {
  const drafts = useContext(DraftsContext);
  if (drafts === null) {
    throw new Error("Drafts are only kept inside the shell.");
  }
  return drafts;
}
