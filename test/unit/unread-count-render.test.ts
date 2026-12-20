import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * `unreadCount` stops at `UNREAD_COUNT_CAP`, where 100 means "100 or more",
 * so the web client must never show an unread count as a raw number. Every
 * count a person sees goes through a `formatUnread*` function from
 * `src/shared/read-state.ts`, which shows "99+" at the cap. This test scans
 * the web client for the ways a count gets printed raw: as a whole JSX or
 * template expression, after `&&` in JSX, through `String()` or `toString()`,
 * or joined to a string with `+`. `data-*` attributes are exempt: they are
 * machine-readable, and browser tests read the exact count from them.
 */

const WEB_DIR = path.resolve(__dirname, "../../src/web");

/** A reference to an unread count, such as `entry.unreadCount`, `totalUnreadDms`, or `alertUnreadCount`. */
const COUNT =
  String.raw`(?:[A-Za-z_$][\w$]*\??\.)*(?!format|compute)(?:[a-z]*[Uu]nread\w*Count|totalUnread\w+|\w*Unreads)\b`;

const RAW_RENDERS = [
  // `{entry.unreadCount}` or `${count}`, except as a `data-*` attribute value.
  new RegExp(String.raw`(?<!data-[\w-]+=)(?:\{|\$\{)\s*${COUNT}\s*\}`, "g"),
  new RegExp(String.raw`&&\s*${COUNT}\s*\}`, "g"),
  new RegExp(String.raw`String\(\s*${COUNT}\s*\)`, "g"),
  new RegExp(String.raw`${COUNT}\s*\.\s*to(?:Locale)?String\(`, "g"),
  new RegExp(String.raw`["'\`]\s*\+\s*${COUNT}|${COUNT}\s*\+\s*["'\`]`, "g"),
];

/** Every place in `source` that prints an unread count without a `formatUnread*` function. */
function findRawUnreadCountRenders(fileName: string, source: string): string[] {
  const findings: string[] = [];
  for (const pattern of RAW_RENDERS) {
    for (const match of source.matchAll(pattern)) {
      const line = source.slice(0, match.index).split("\n").length;
      findings.push(`${fileName}:${line}: ${match[0]}`);
    }
  }
  return findings.sort();
}

function webSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return webSources(full);
    }
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe("unread counts in the web client", () => {
  it("flags a raw unread count in JSX, attributes, template strings, and string joins", () => {
    const findings = findRawUnreadCountRenders(
      "Example.tsx",
      [
        "const a = <span>{conversation.unreadCount}</span>;",
        "const b = <span aria-label={String(totalUnreadDms)} />;",
        "const c = `${summary.unreadMentionCount} unread`;",
        "const d = <b>{hasUnread && alertUnreadCount}</b>;",
        'const e = "(" + entry.unreadCount + ")";',
        "const f = <i title={entry?.unreadMentionCount.toString()} />;",
      ].join("\n"),
    );
    expect(findings).toEqual([
      "Example.tsx:1: {conversation.unreadCount}",
      "Example.tsx:2: String(totalUnreadDms)",
      "Example.tsx:3: ${summary.unreadMentionCount}",
      "Example.tsx:4: && alertUnreadCount}",
      'Example.tsx:5: " + entry.unreadCount',
      "Example.tsx:6: entry?.unreadMentionCount.toString(",
    ]);
  });

  it("accepts counts printed through formatUnread*, used as conditions, or kept in data-* attributes", () => {
    const findings = findRawUnreadCountRenders(
      "Example.tsx",
      [
        'import { formatUnreadBadgeCount } from "../shared/read-state";',
        "const a = <span>{formatUnreadBadgeCount(conversation.unreadCount)}</span>;",
        "const b = item.unreadCount > 0 ? <b title={formatUnreadMessageCount(item.unreadCount)}>{formatUnreadBadgeCount(item.unreadCount)}</b> : null;",
        "const c = <i data-unread-count={entry.unreadCount}>{item.unreadMentionCount > 0 && <b>@ {formatUnreadBadgeCount(item.unreadMentionCount)}</b>}</i>;",
        "const d = `(${formatUnreadBadgeCount(alertUnreadCount)}) title`;",
        "const e = { unreadCount: state.unreadCount };",
      ].join("\n"),
    );
    expect(findings).toEqual([]);
  });

  it("prints every unread count in src/web through a formatUnread* function", () => {
    const sources = webSources(WEB_DIR);
    expect(sources.length).toBeGreaterThan(20);
    const findings = sources.flatMap((file) =>
      findRawUnreadCountRenders(path.relative(WEB_DIR, file), readFileSync(file, "utf8")),
    );
    expect(findings).toEqual([]);
  });
});
