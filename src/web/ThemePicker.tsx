import { COLOR_THEMES, type PaletteId } from "./color-themes";
import type { ResolvedTheme } from "./theme";

interface ThemePickerProps {
  palette: PaletteId;
  /** The mode in use, so each preview shows the colors that picking it would give now. */
  mode: ResolvedTheme;
  onSelect: (palette: PaletteId) => void;
}

/** A grid of small previews, one for each color theme. */
export function ThemePicker({ palette, mode, onSelect }: ThemePickerProps): React.JSX.Element {
  return (
    <div className="theme-picker" role="group" aria-label="Color theme">
      {COLOR_THEMES.map((theme) => (
        <button
          key={theme.name}
          type="button"
          className="theme-choice"
          aria-pressed={theme.id === palette}
          title={theme[mode]}
          onClick={() => onSelect(theme.id)}
        >
          <span
            className="theme-swatch"
            data-theme={mode}
            data-palette={theme.id ?? undefined}
            aria-hidden="true"
          >
            <span className="theme-swatch-side" />
            <span className="theme-swatch-text" />
            <span className="theme-swatch-accent" />
          </span>
          <span className="theme-choice-name">{theme.name}</span>
        </button>
      ))}
    </div>
  );
}
