import { useCallback, useEffect, useState } from "react";

import { COLOR_THEMES, manifestPath, type PaletteId, type ThemePreference } from "./color-themes";

export type { ThemePreference };
export type ResolvedTheme = "light" | "dark";

const THEME_STORAGE_KEY = "confab-theme";
const PALETTE_STORAGE_KEY = "confab-palette";

function isThemePreference(value: string | null): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") {
    return "system";
  }
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

function readStoredPalette(): PaletteId {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const stored = window.localStorage.getItem(PALETTE_STORAGE_KEY);
    return COLOR_THEMES.find((theme) => theme.id === stored)?.id ?? null;
  } catch {
    return null;
  }
}

function applyPaletteToDocument(palette: PaletteId): void {
  if (typeof document === "undefined") {
    return;
  }
  if (palette === null) {
    delete document.documentElement.dataset.palette;
  } else {
    document.documentElement.dataset.palette = palette;
  }
}

function systemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "light";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === "system" ? systemTheme() : preference;
}

function applyThemeToDocument(preference: ThemePreference, resolved: ResolvedTheme): void {
  if (typeof document === "undefined") {
    return;
  }
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePreference = preference;
}

/**
 * Links the manifest with this look's background. An installed app on an iPhone shows that color behind both
 * screens while a swipe goes back or forward. A page can't set it in another way, and can't stop the swipe.
 */
function linkManifest(palette: PaletteId, preference: ThemePreference): void {
  document.querySelector('link[rel="manifest"]')?.setAttribute("href", manifestPath(palette, preference));
}

/** Synchronously applies the persisted theme before React renders its first frame. */
export function initializeTheme(): void {
  const preference = readStoredPreference();
  const palette = readStoredPalette();
  applyThemeToDocument(preference, resolveTheme(preference));
  applyPaletteToDocument(palette);
  linkManifest(palette, preference);
}

export interface ThemeController {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
  cyclePreference: () => void;
  palette: PaletteId;
  setPalette: (next: PaletteId) => void;
}

/**
 * Persists the user's System / Light / Dark preference and color theme in `localStorage`, so each
 * browser keeps its own, and mirrors them onto the document element as `data-theme` (the resolved
 * light or dark) and `data-palette` (absent for Confab's own colors).
 */
export function useTheme(): ThemeController {
  const [preference, setPreferenceState] = useState<ThemePreference>(readStoredPreference);
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(readStoredPreference()));
  const [palette, setPaletteState] = useState<PaletteId>(readStoredPalette);

  useEffect(() => {
    const nextResolved = resolveTheme(preference);
    setResolved(nextResolved);
    applyThemeToDocument(preference, nextResolved);

    if (preference !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent): void => {
      const updated: ResolvedTheme = event.matches ? "dark" : "light";
      setResolved(updated);
      applyThemeToDocument("system", updated);
    };
    media.addEventListener("change", onChange);
    return () => {
      media.removeEventListener("change", onChange);
    };
  }, [preference]);

  useEffect(() => linkManifest(palette, preference), [palette, preference]);

  const setPreference = useCallback((next: ThemePreference): void => {
    setPreferenceState(next);
    const nextResolved = resolveTheme(next);
    setResolved(nextResolved);
    applyThemeToDocument(next, nextResolved);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota or private browsing errors.
    }
  }, []);

  const cyclePreference = useCallback((): void => {
    const next: ThemePreference =
      preference === "system" ? "light" : preference === "light" ? "dark" : "system";
    setPreference(next);
  }, [preference, setPreference]);

  const setPalette = useCallback((next: PaletteId): void => {
    setPaletteState(next);
    applyPaletteToDocument(next);
    try {
      if (next === null) {
        window.localStorage.removeItem(PALETTE_STORAGE_KEY);
      } else {
        window.localStorage.setItem(PALETTE_STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage quota or private browsing errors.
    }
  }, []);

  return { preference, resolved, setPreference, cyclePreference, palette, setPalette };
}
