import { action } from "../items";
import type { ContextMenuItem } from "../types";

/** Makes a Conversation a Favorite, or takes it off. */
export function favoriteItem(
  isFavorite: boolean,
  setFavorite: (favorite: boolean) => void,
): ContextMenuItem {
  return action(
    "favorite",
    isFavorite ? "Remove from favorites" : "Add to favorites",
    () => setFavorite(!isFavorite),
    { icon: "star" },
  );
}
