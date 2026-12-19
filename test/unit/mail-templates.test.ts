import { describe, expect, it } from "vitest";

import { buildMessage } from "../../src/worker/mail/message";
import {
  buildInviteEmail,
  buildTestEmail,
  cleanName,
  escapeHtml,
} from "../../src/worker/mail/templates";

const URL = "https://chat.example.com/invite#inv_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const EXPIRES = "2026-12-26T12:00:00.000Z";

const HOSTILE_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["a script tag", "<script>alert(1)</script>"],
  ["quotes and ampersands", `Tom & "Jerry" <it's>`],
  ["an attribute breakout", `"><img src=x onerror=alert(1)>`],
  ["CR and LF with a header", "Ada\r\nBcc: evil@example.com\r\n\r\nbody"],
  ["a very long name", "x".repeat(5_000)],
  ["non-ASCII text", "Zoe\u0308 \u65e5\u672c\u8a9e \ud83d\ude00 caf\u00e9"],
  ["a right-to-left override", "Ada \u202eevil\u202c"],
  ["control characters", "A\u0000B\u0007C\u001bD"],
  ["only whitespace", " \t\r\n "],
];

/** Names of every tag in order. A hostile name that survived would add one. */
function tagNames(html: string): string[] {
  return [...html.matchAll(/<\/?([a-zA-Z!][a-zA-Z0-9]*)/g)].map((match) => (match[0].startsWith("</") ? "/" : "") + (match[1] ?? ""));
}

const INVITE_TAGS = [
  "!doctype", "html", "body", "div",
  "p", "strong", "/strong", "strong", "/strong", "/p",
  "p", "a", "/a", "/p",
  "p", "/p",
  "p", "a", "/a", "/p",
  "p", "/p",
  "p", "/p",
  "/div", "/body", "/html",
];

const TEST_TAGS = [
  "!doctype", "html", "body", "div",
  "p", "strong", "/strong", "/p",
  "p", "strong", "/strong", "/p",
  "p", "/p",
  "/div", "/body", "/html",
];

function decodeQuotedPrintable(value: string): string {
  return Buffer.from(
    value.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_m, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    ),
    "latin1",
  ).toString("utf8");
}

describe("cleanName", () => {
  it("keeps an ordinary name as is", () => {
    expect(cleanName("Ada Lovelace", "x")).toBe("Ada Lovelace");
  });

  it("turns line breaks and controls into spaces, drops overrides, and falls back when nothing is left", () => {
    expect(cleanName("Ada\r\nBcc: x", "x")).toBe("Ada Bcc: x");
    expect(cleanName("A\u0000B", "x")).toBe("A B");
    expect(cleanName("Ada \u202eevil\u202c", "x")).toBe("Ada evil");
    expect(cleanName(" \t\r\n ", "fallback")).toBe("fallback");
  });

  it("caps length at 80 characters without splitting a surrogate pair", () => {
    const long = cleanName("\ud83d\ude00".repeat(200), "x");
    expect(Array.from(long)).toHaveLength(80);
    expect(long.endsWith("...")).toBe(true);
    expect(cleanName("y".repeat(80), "x")).toBe("y".repeat(80));
  });
});

describe("escapeHtml", () => {
  it("escapes the five characters that matter in text and attributes", () => {
    expect(escapeHtml(`<a href="x" title='y'>&`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;");
  });
});

describe("invite email", () => {
  const base = {
    to: "ada@example.com",
    workspaceName: "Acme Chat",
    inviterName: "Grace Hopper",
    inviteUrl: URL,
    expiresAt: EXPIRES,
  };

  it("names the Workspace and the inviting Admin, carries the link and the 7-day expiry", () => {
    const message = buildInviteEmail(base);
    expect(message.to).toBe("ada@example.com");
    expect(message.subject).toBe("Grace Hopper invited you to join Acme Chat on Confab");
    expect(message.text).toBe(
      [
        "Grace Hopper invited you to join Acme Chat on Confab.",
        "",
        "Accept the invitation:",
        URL,
        "",
        "This link works once and expires in 7 days (on 26 Dec 2026). It is meant for this email address only.",
        "",
        "If you were not expecting this invitation, you can ignore this email.",
        "",
      ].join("\n"),
    );
    expect(message.html).toContain(`href="${URL}"`);
    expect(message.html).toContain("<strong>Grace Hopper</strong>");
    expect(message.html).toContain("<strong>Acme Chat</strong>");
    expect(message.html).toContain("expires in 7 days (on 26 Dec 2026)");
  });

  it("puts the token only in the URL fragment of the link it was given, and nowhere else", () => {
    const message = buildInviteEmail(base);
    const token = URL.split("#")[1] ?? "";
    for (const part of [message.text, message.html]) {
      expect(part.split(token).length - 1).toBeGreaterThanOrEqual(1);
      expect(part).not.toContain(`?${token}`);
    }
    expect(message.subject).not.toContain(token);
  });

  it("adds no markup to the text part", () => {
    const { text } = buildInviteEmail(base);
    expect(text).not.toMatch(/[<>]/);
  });

  it("is ASCII apart from the names it was given", () => {
    const message = buildInviteEmail(base);
    expect(message.subject + message.text + message.html).toMatch(/^[\x09\x0a\x20-\x7e]*$/);
  });

  it.each(HOSTILE_NAMES)("keeps %s inert as the Workspace name and the inviter name", (_label, hostile) => {
    const message = buildInviteEmail({ ...base, workspaceName: hostile, inviterName: hostile });

    // No raw hostile markup survives into the HTML part.
    expect(message.html).not.toMatch(/<script/i);
    expect(message.html).not.toMatch(/<img/i);
    expect(message.html.match(/<a /g)).toHaveLength(2);
    expect(tagNames(message.html)).toEqual(INVITE_TAGS);
    // The subject is one clean line.
    expect(message.subject).not.toMatch(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e]/);
    // The text part carries the name as plain text and adds nothing of its own.
    expect(message.text.split("\n")[0]).not.toMatch(/[\r\u0000-\u0008\u000b-\u001f]/);

    // The mail module accepts it, and the finished message has no injected header or extra part.
    const built = buildMessage({
      from: { address: "noreply@confab.test", name: "Confab" },
      message,
      messageIdDomain: "chat.example.com",
      now: new Date("2026-12-19T12:00:00Z"),
      token: "abcdef0123456789",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const headerBlock = built.raw.slice(0, built.raw.indexOf("\r\n\r\n"));
    expect(headerBlock).not.toMatch(/^Bcc:/im);
    expect(headerBlock.split("\r\n").filter((line) => /^[A-Za-z-]+:/.test(line)).map((line) => line.split(":")[0])).toEqual([
      "Date",
      "From",
      "To",
      "Subject",
      "Message-ID",
      "MIME-Version",
      "Auto-Submitted",
      "Content-Type",
    ]);
    expect(built.raw.match(/^--confab-abcdef0123456789$/gm)).toHaveLength(2);
    const htmlPart = built.raw.split("Content-Type: text/html; charset=utf-8")[1] ?? "";
    expect(decodeQuotedPrintable(htmlPart)).not.toMatch(/<script/i);
  });

  it("shows hostile markup as escaped text in the HTML part", () => {
    const message = buildInviteEmail({ ...base, workspaceName: "<b>&\"'", inviterName: "x" });
    expect(message.html).toContain("<strong>&lt;b&gt;&amp;&quot;&#39;</strong>");
  });

  it("escapes the link too, in case APP_URL ever carries a quote", () => {
    const message = buildInviteEmail({ ...base, inviteUrl: 'https://x.test/invite#a"b<c' });
    expect(message.html).not.toContain('a"b<c');
    expect(message.html).toContain("a&quot;b&lt;c");
  });

  it("falls back for names that are empty after cleaning", () => {
    const message = buildInviteEmail({ ...base, workspaceName: "\r\n", inviterName: "\u0000" });
    expect(message.subject).toBe("An Admin invited you to join a Workspace on Confab");
  });

  it("omits the date when the expiry cannot be read, and keeps the 7 days", () => {
    const message = buildInviteEmail({ ...base, expiresAt: "not a date" });
    expect(message.text).toContain("expires in 7 days.");
    expect(message.text).not.toContain("(on ");
  });
});

describe("test email", () => {
  const base = { to: "admin@example.com", workspaceName: "Acme Chat", adminName: "Grace Hopper" };

  it("is a fixed message that names the Workspace and the Admin and carries no link", () => {
    const message = buildTestEmail(base);
    expect(message.to).toBe("admin@example.com");
    expect(message.subject).toBe("Confab test email");
    expect(message.text).toContain("test message from Acme Chat on Confab");
    expect(message.text).toContain("Grace Hopper asked for it");
    expect(message.text).not.toMatch(/https?:|[<>]/);
    expect(message.html).not.toMatch(/<a /);
    expect(message.subject + message.text + message.html).toMatch(/^[\x09\x0a\x20-\x7e]*$/);
  });

  it.each(HOSTILE_NAMES)("keeps %s inert as the Workspace name and the Admin name", (_label, hostile) => {
    const message = buildTestEmail({ ...base, workspaceName: hostile, adminName: hostile });
    expect(message.html).not.toMatch(/<script/i);
    expect(message.html).not.toMatch(/<img/i);
    expect(tagNames(message.html)).toEqual(TEST_TAGS);
    const built = buildMessage({
      from: { address: "noreply@confab.test", name: null },
      message,
      messageIdDomain: "chat.example.com",
      now: new Date("2026-12-19T12:00:00Z"),
      token: "abcdef0123456789",
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.raw.slice(0, built.raw.indexOf("\r\n\r\n"))).not.toMatch(/^Bcc:/im);
    }
  });
});
