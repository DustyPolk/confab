import { StarIcon } from "./Icons";

/** The star in the header of a Channel or DM. */
export function FavoriteButton({
  isFavorite,
  onChange,
}: {
  isFavorite: boolean;
  onChange: (favorite: boolean) => void;
}): React.JSX.Element {
  const label = isFavorite ? "Remove from favorites" : "Add to favorites";
  return (
    <button
      type="button"
      className={`button--icon favorite-btn${isFavorite ? " favorite-btn--on" : ""}`}
      aria-label={label}
      title={label}
      onClick={() => onChange(!isFavorite)}
    >
      <StarIcon size={16} filled={isFavorite} />
    </button>
  );
}
