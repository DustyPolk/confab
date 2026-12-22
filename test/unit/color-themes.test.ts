import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { COLOR_THEMES } from "../../src/web/color-themes";

const css = readFileSync(new URL("../../src/web/styles/themes.css", import.meta.url), "utf8");

function tokensOf(palette: string, mode: string): string[] {
  const start = css.indexOf(`[data-palette="${palette}"][data-theme="${mode}"] {`);
  expect(start, `${palette} ${mode} is in themes.css`).toBeGreaterThan(-1);
  return [...css.slice(start, css.indexOf("\n}", start)).matchAll(/^ {2}(--[\w-]+):/gm)].map((match) => match[1]!);
}

describe("color themes", () => {
  const ids = COLOR_THEMES.flatMap((theme) => (theme.id === null ? [] : [theme.id]));

  it("gives every theme the same tokens in light and in dark", () => {
    const expected = tokensOf(ids[0]!, "dark");
    expect(expected).toContain("--bg");
    for (const id of ids) {
      expect(tokensOf(id, "light"), `${id} light`).toEqual(expected);
      expect(tokensOf(id, "dark"), `${id} dark`).toEqual(expected);
    }
  });

  it("offers every theme that has colors", () => {
    const styled = new Set([...css.matchAll(/\[data-palette="([\w-]+)"\]/g)].map((match) => match[1]));
    expect([...styled].sort()).toEqual([...ids].sort());
  });
});
