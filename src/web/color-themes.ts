/** A color theme and what its light and dark versions are called. `id` null is Confab's own look. */
interface ColorTheme {
  id: string | null;
  name: string;
  light: string;
  dark: string;
}

/** Each theme with an id has its colors in `styles/themes.css`, under `data-palette`. */
export const COLOR_THEMES = [
  { id: null, name: "Confab", light: "Confab Light", dark: "Confab Dark" },
  { id: "catppuccin", name: "Catppuccin", light: "Catppuccin Latte", dark: "Catppuccin Mocha" },
  { id: "dracula", name: "Dracula", light: "Dracula Alucard", dark: "Dracula" },
  { id: "gruvbox", name: "Gruvbox", light: "Gruvbox Light", dark: "Gruvbox Dark" },
  { id: "nord", name: "Nord", light: "Nord Light", dark: "Nord" },
  { id: "one", name: "Atom One", light: "One Light", dark: "One Dark" },
  { id: "rose-pine", name: "Rosé Pine", light: "Rosé Pine Dawn", dark: "Rosé Pine" },
  { id: "solarized", name: "Solarized", light: "Solarized Light", dark: "Solarized Dark" },
  { id: "tokyo-night", name: "Tokyo Night", light: "Tokyo Night Day", dark: "Tokyo Night" },
] as const satisfies readonly ColorTheme[];

export type PaletteId = (typeof COLOR_THEMES)[number]["id"];

export const THEME_PREFERENCES = ["system", "light", "dark"] as const;

export type ThemePreference = (typeof THEME_PREFERENCES)[number];

/** The web app manifest with the background of this look. vite.config.ts makes one for each. */
export function manifestPath(palette: PaletteId, preference: ThemePreference): string {
  return `/manifests/${palette ?? "confab"}-${preference}.webmanifest`;
}
