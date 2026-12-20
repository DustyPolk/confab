import { describe, expect, it } from "vitest";

import type { SearchHighlightRange } from "../../src/shared/api";
import { computeHighlightRanges, type SearchTerm } from "../../src/shared/search";

const WORD_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

function characterLength(value: string): number {
  return Array.from(value).length;
}

function sanitizeFtsValue(value: string): string {
  return value.replace(/\u0000/g, " ").trim();
}

function tokenizeWords(text: string) {
  const tokens: { lower: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(WORD_TOKEN_PATTERN)) {
    const start = match.index;
    if (start !== undefined && match[0].length > 0) {
      tokens.push({ lower: match[0].toLowerCase(), start, end: start + match[0].length });
    }
  }
  return tokens;
}

function mergeRanges(ranges: readonly SearchHighlightRange[]): SearchHighlightRange[] {
  if (ranges.length <= 1) {
    return [...ranges];
  }
  const sorted = [...ranges].sort((l, r) => l.start - r.start || l.end - r.end);
  const merged: SearchHighlightRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous === undefined || range.start > previous.end) {
      merged.push({ start: range.start, end: range.end });
    } else if (range.end > previous.end) {
      merged[merged.length - 1] = { start: previous.start, end: range.end };
    }
  }
  return merged;
}

/** Verbatim copy of the original O(tokens x terms x words) implementation. */
function referenceComputeHighlightRanges(
  text: string,
  terms: readonly SearchTerm[],
): SearchHighlightRange[] {
  if (text.length === 0 || terms.length === 0) {
    return [];
  }
  const textTokens = tokenizeWords(text);
  if (textTokens.length === 0) {
    return [];
  }
  const rawRanges: SearchHighlightRange[] = [];
  for (const term of terms) {
    const queryWords = tokenizeWords(term.value).map((token) => token.lower);
    if (queryWords.length === 0) {
      continue;
    }
    const allowPrefixOnLast =
      term.kind === "term" && characterLength(sanitizeFtsValue(term.value)) >= 2;
    const maxStart = textTokens.length - queryWords.length;
    for (let i = 0; i <= maxStart; i += 1) {
      let matched = true;
      for (let j = 0; j < queryWords.length; j += 1) {
        const candidate = textTokens[i + j]!.lower;
        const expected = queryWords[j]!;
        const isLast = j === queryWords.length - 1;
        if (isLast && allowPrefixOnLast) {
          if (!candidate.startsWith(expected)) {
            matched = false;
            break;
          }
        } else if (candidate !== expected) {
          matched = false;
          break;
        }
      }
      if (matched) {
        rawRanges.push({
          start: textTokens[i]!.start,
          end: textTokens[i + queryWords.length - 1]!.end,
        });
      }
    }
  }
  return mergeRanges(rawRanges);
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A small vocabulary makes repeated words, shared prefixes, and phrase hits common.
const VOCABULARY = [
  "a", "ab", "abc", "abcd", "deploy", "deployment", "deployed", "roll", "rollout", "plan",
  "planning", "Déjà", "vu", "naïve", "İstanbul", "straße", "日本語", "日本", "ß", "x1", "42",
  "v2", "😀", "emoji😀word", "ǅ", "ÀÉ",
];
const SEPARATORS = [" ", "  ", ", ", ". ", "-", "\n", "_", "/", " — ", "\t"];

describe("computeHighlightRanges equivalence", () => {
  it("matches the original implementation on randomized texts and queries", () => {
    const random = mulberry32(0xc0ffee);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    for (let round = 0; round < 3000; round += 1) {
      let text = "";
      const wordCount = Math.floor(random() * 40);
      for (let i = 0; i < wordCount; i += 1) {
        text += pick(VOCABULARY) + pick(SEPARATORS);
      }
      const terms: SearchTerm[] = [];
      const termCount = Math.floor(random() * 8);
      for (let i = 0; i < termCount; i += 1) {
        const wordsInTerm = 1 + Math.floor(random() * 3);
        const value = Array.from({ length: wordsInTerm }, () => {
          const word = pick(VOCABULARY);
          return random() < 0.4 ? Array.from(word).slice(0, 1 + Math.floor(random() * 3)).join("") : word;
        }).join(random() < 0.5 ? " " : "-");
        terms.push({ kind: random() < 0.5 ? "term" : "phrase", value });
      }
      if (random() < 0.1) {
        terms.push({ kind: "term", value: "!!!" });
      }
      expect(computeHighlightRanges(text, terms), JSON.stringify({ text, terms })).toEqual(
        referenceComputeHighlightRanges(text, terms),
      );
    }
  });
});
