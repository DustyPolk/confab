#!/usr/bin/env node
// Fails when a required text/background (or focus/border) pair in tokens.css is under its WCAG ratio.
// Light tokens are read from the `:root {` block and dark overrides from `:root[data-theme="dark"] {`
// in src/web/styles/tokens.css; a token is `--name: #hex;` or `var(--other)`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cssPath = fileURLToPath(new URL("../src/web/styles/tokens.css", import.meta.url));
const css = readFileSync(cssPath, "utf8");

function readBlock(opener) {
  const start = css.indexOf(opener);
  if (start === -1) throw new Error(`tokens.css has no ${opener} block`);
  const end = css.indexOf("\n}", start);
  const tokens = new Map();
  for (const m of css.slice(start, end).matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)) tokens.set(m[1], m[2].trim());
  return tokens;
}

const light = readBlock(":root {");
const dark = readBlock(':root[data-theme="dark"] {');
const hex = "#[0-9a-fA-F]{6}";

function resolve(name, theme, depth = 0) {
  const value = (theme === "dark" ? dark.get(name) : undefined) ?? light.get(name);
  if (value === undefined || depth > 5) throw new Error(`Unknown token ${name}`);
  const alias = value.match(/^var\((--[\w-]+)\)$/);
  if (alias) return resolve(alias[1], theme, depth + 1);
  if (new RegExp(`^${hex}$`).test(value)) return value;
  throw new Error(`Token ${name} is not a hex value: ${value}`);
}

function luminance(color) {
  const channel = (i) => {
    const c = parseInt(color.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// [foreground, background, minimum ratio, themes]
const both = ["light", "dark"];
const tagColors = ["gray", "blue", "red", "green", "yellow"];
const pairs = [
  ...tagColors.flatMap((color) => [
    [`--tag-${color}-text`, `--tag-${color}-bg`, 4.5, both],
    ["--text-muted", `--tag-${color}-lane`, 4.5, both],
  ]),
  ["--text", "--bg", 4.5, both],
  ["--text-strong", "--bg", 4.5, both],
  ["--text-muted", "--bg", 4.5, both],
  ["--text-subtle", "--bg", 4.5, both],
  ["--text-muted", "--surface-hover", 4.5, both],
  ["--text-muted", "--surface-subtle", 4.5, both],
  ["--text", "--surface", 4.5, both],
  ["--text", "--surface-hover", 4.5, both],
  ["--text-muted", "--surface", 4.5, both],
  ["--error", "--surface", 4.5, both],
  ["--error", "--surface-hover", 4.5, both],
  ["--accent", "--bg", 4.5, both],
  ["--accent", "--accent-soft", 4.5, both],
  ["--mention-text", "--mention-bg", 4.5, both],
  ["--mention-self-text", "--mention-self-bg", 4.5, both],
  ["--code-inline-text", "--code-bg", 4.5, both],
  ["--selected-text", "--selected-bg", 4.5, both],
  ["--cta-contrast", "--cta", 4.5, both],
  ["--cta-contrast", "--cta-hover", 4.5, both],
  ["--on-fill", "--error-solid", 4.5, both],
  ["--on-fill", "--sidebar-badge-mention", 4.5, both],
  ["--error", "--error-bg", 4.5, both],
  ["--error", "--bg", 4.5, both],
  ["--ok", "--ok-bg", 4.5, both],
  ["--warning", "--warning-bg", 4.5, both],
  ["--chrome-text", "--chrome-bg", 4.5, both],
  ["--chrome-text-muted", "--chrome-bg", 4.5, both],
  ["--sidebar-text", "--sidebar-bg", 4.5, both],
  ["--sidebar-text-bright", "--sidebar-bg", 4.5, both],
  ["--sidebar-text-muted", "--sidebar-bg", 4.5, both],
  ["--sidebar-active-text", "--sidebar-active-bg", 4.5, both],
  ["--chrome-warn-text", "--chrome-warn-bg", 4.5, both],
  ["--chrome-error-text", "--chrome-error-bg", 4.5, both],
  ["--mention-text", "--bg", 4.5, both],
  // Non-text: focus indicators and input borders need 3:1.
  ["--focus-on-chrome", "--chrome-bg", 3, both],
  ["--focus-on-chrome", "--sidebar-bg", 3, both],
  ["--accent", "--bg", 3, both],
  ["--border-strong", "--bg", 3, both],
  ["--border-strong", "--input-bg", 3, both],
];

// Hover surfaces must be visibly different from the surfaces they sit on.
const distinct = [
  ["--surface-hover", "--surface"],
  ["--surface-hover", "--bg"],
  ["--surface-hover", "--surface-muted"],
];
const MIN_DISTINCT = 1.05;

let failures = 0;
const row = (ok, theme, label, value, min) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${theme.padEnd(5)} ${label.padEnd(46)} ${value.toFixed(2)} (min ${min})`);
};

for (const theme of both) {
  for (const [fg, bg, min, themes] of pairs) {
    if (!themes.includes(theme)) continue;
    const value = ratio(resolve(fg, theme), resolve(bg, theme));
    row(value >= min, theme, `${fg} on ${bg}`, value, min);
  }
  for (const [a, b] of distinct) {
    const value = ratio(resolve(a, theme), resolve(b, theme));
    row(value >= MIN_DISTINCT, theme, `${a} vs ${b}`, value, MIN_DISTINCT);
  }
}

if (failures > 0) {
  console.error(`\n${failures} contrast check(s) failed`);
  process.exit(1);
}
console.log("\nAll contrast checks passed");
