import { describe, expect, it } from "vitest";

import { buildMessage } from "../../src/worker/mail/message";
import {
  buildAdminPasswordResetEmail,
  buildInviteEmail,
  buildPasswordResetEmail,
  buildTestEmail,
  cleanName,
  clipToUtf16Units,
  defang,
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
    expect(message.subject).toBe("You are invited to join Acme Chat on Confab");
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

    expect(message.html).not.toMatch(/<script/i);
    expect(message.html).not.toMatch(/<img/i);
    expect(message.html.match(/<a /g)).toHaveLength(2);
    expect(tagNames(message.html)).toEqual(INVITE_TAGS);
    expect(message.subject).not.toMatch(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e]/);
    expect(message.text.split("\n")[0]).not.toMatch(/[\r\u0000-\u0008\u000b-\u001f]/);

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
    expect(message.subject).toBe("You are invited to join a Workspace on Confab");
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

/**
 * Every value the validators accept as a Workspace name or display name: up to
 * 80 code points. The handle is not used by any template.
 */
const MAX_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["80 emoji", "\u{1F600}".repeat(80)],
  ["80 CJK characters", "\u65e5\u672c\u8a9e\u6f22".repeat(20)],
  ["combining accents", "e\u0301".repeat(40)],
  ["one base with 79 combining marks", `a${"\u0301".repeat(79)}`],
  ["one base with 79 astral combining marks", `a${"\u{1D165}".repeat(79)}`],
  ["80 code points of joined family emoji", Array.from("\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d".repeat(27)).slice(0, 80).join("")],
  ["80 at signs", "@".repeat(80)],
  ["80 dotted tokens", "a.bc ".repeat(16)],
  ["80 angle brackets", "<".repeat(80)],
];

/** True when every surrogate is half of a pair. */
function isWellFormed(value: string): boolean {
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);
}

describe("clipToUtf16Units", () => {
  it("leaves a value that fits alone", () => {
    expect(clipToUtf16Units("Acme", 10, "x")).toBe("Acme");
  });

  it("cuts at a character boundary, keeps the result within the limit, and ends with an ellipsis", () => {
    const clipped = clipToUtf16Units("\u{1F600}".repeat(80), 100, "x");
    expect(clipped.length).toBeLessThanOrEqual(100);
    expect(clipped.endsWith("...")).toBe(true);
    expect(isWellFormed(clipped)).toBe(true);
    expect(clipped.slice(0, -3)).toBe("\u{1F600}".repeat((clipped.length - 3) / 2));
  });

  it("never splits a grapheme", () => {
    const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
    const clipped = clipToUtf16Units(family.repeat(20), 40, "x");
    expect(clipped.length).toBeLessThanOrEqual(40);
    expect(clipped.slice(0, -3)).toBe(family.repeat((clipped.length - 3) / family.length));
    const accented = clipToUtf16Units(`${"e\u0301".repeat(30)}`, 21, "x");
    expect(accented.slice(0, -3)).toBe("e\u0301".repeat((accented.length - 3) / 2));
  });

  it("uses the fallback when even the first grapheme does not fit", () => {
    expect(clipToUtf16Units(`a${"\u{1D165}".repeat(79)}`, 100, "a Workspace")).toBe("a Workspace");
  });
});

describe("every template builds for the longest names a Member or Workspace can have", () => {
  const sender = { address: "noreply@confab.test", name: "Confab" };
  const build = (message: ReturnType<typeof buildInviteEmail>) =>
    buildMessage({
      from: sender,
      message,
      messageIdDomain: "chat.example.com",
      now: new Date("2026-12-19T12:00:00Z"),
      token: "abcdef0123456789",
    });

  it.each(MAX_NAMES)("invite email with %s as both names", (_label, name) => {
    expect(Array.from(name).length).toBeLessThanOrEqual(80);
    const message = buildInviteEmail({
      to: "ada@example.com",
      workspaceName: name,
      inviterName: name,
      inviteUrl: URL,
      expiresAt: EXPIRES,
    });
    expect(message.subject.length).toBeLessThanOrEqual(300);
    expect(isWellFormed(message.subject)).toBe(true);
    expect(build(message)).toMatchObject({ ok: true });
  });

  it.each(MAX_NAMES)("test email with %s as both names", (_label, name) => {
    const message = buildTestEmail({ to: "admin@example.com", workspaceName: name, adminName: name });
    expect(build(message)).toMatchObject({ ok: true });
  });
});

const PHISHING_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["a sign-in lure with a URL", "URGENT: sign in at https://evil.example/login"],
  ["a spoofed address", "IT Security <security@bank.com>"],
  ["a bare host", "evil.example/login now"],
  ["www", "www.evil.example"],
  ["a scheme without slashes", "mailto:security@bank.com or tel:+15551234567"],
  ["an IPv4 address", "go to 192.168.0.1/admin"],
  ["fullwidth look-alikes", "security\uff20bank\uff0ecom and evil\uff0eexample"],
  ["a host after an at sign", "me@evil.example"],
];

const ORDINARY_NAMES = [
  "Acme Inc.",
  "J. R. R. Tolkien",
  "St. Mary's Reading Club",
  "Dr. Strangelove",
  "Mary-Jane O'Neil Jr.",
  "Zo\u00eb \u65e5\u672c\u8a9e caf\u00e9",
  "Release 2.0 crew",
  "Wait... what?",
  "Tom & Jerry",
];

/** Anything a mail client would turn into a link or an address, outside the one allowed link. */
function linkableTokens(part: string, allowedUrl: string): string[] {
  const rest = part.split(allowedUrl).join(" ").split(escapeHtml(allowedUrl)).join(" ");
  return [
    ...(rest.match(/[a-z][a-z0-9+.-]*:\/\/\S*/gi) ?? []),
    ...(rest.match(/\bwww\./gi) ?? []),
    ...(rest.match(/@/g) ?? []),
    ...(rest.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []),
    ...(rest.match(/(?<![\p{L}\p{N}_-])(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}(?![\p{L}\p{N}_-])/gu) ?? []),
  ];
}

describe("defang", () => {
  it.each([
    ["URGENT: sign in at https://evil.example/login", "URGENT: sign in at https[://]evil[.]example/login"],
    ["IT Security <security@bank.com>", "IT Security <security[at]bank[.]com>"],
    ["www.evil.example", "www[.]evil[.]example"],
    ["go to 192.168.0.1/admin", "go to 192[.]168[.]0[.]1/admin"],
    ["mailto:a@b.co", "mailto[:]a[at]b[.]co"],
  ])("rewrites %s so nothing links", (input, expected) => {
    expect(defang(input)).toBe(expected);
  });

  it.each(ORDINARY_NAMES)("leaves the ordinary name %s as it is", (name) => {
    expect(defang(name)).toBe(name);
  });
});

describe("a name cannot add a link or an address to an email", () => {
  const base = {
    to: "ada@example.com",
    workspaceName: "Acme Chat",
    inviterName: "Grace Hopper",
    inviteUrl: URL,
    expiresAt: EXPIRES,
  };

  it("leaves the inviting Admin's name out of the subject but keeps it in the body", () => {
    const message = buildInviteEmail({ ...base, inviterName: "Zed Quux" });
    expect(message.subject).not.toContain("Zed");
    expect(message.text).toContain("Zed Quux invited you to join Acme Chat on Confab.");
    expect(message.html).toContain("<strong>Zed Quux</strong>");
  });

  it.each(PHISHING_NAMES)("defangs %s in the invite email as either name", (_label, hostile) => {
    const message = buildInviteEmail({ ...base, workspaceName: hostile, inviterName: hostile });
    for (const part of [message.subject, message.text, message.html]) {
      expect(linkableTokens(part, URL)).toEqual([]);
    }
    expect([...message.text.matchAll(/https?:\/\/\S+/g)].map((match) => match[0])).toEqual([URL]);
    expect([...message.html.matchAll(/href="([^"]*)"/g)].map((match) => match[1])).toEqual([URL, URL]);
  });

  it.each(PHISHING_NAMES)("defangs %s in the test email as either name", (_label, hostile) => {
    const message = buildTestEmail({ to: "admin@example.com", workspaceName: hostile, adminName: hostile });
    for (const part of [message.subject, message.text, message.html]) {
      expect(linkableTokens(part, URL)).toEqual([]);
    }
    expect(message.html).not.toMatch(/<a /);
  });

  it.each(ORDINARY_NAMES)("reads %s naturally in the subject and body", (name) => {
    const message = buildInviteEmail({ ...base, workspaceName: name, inviterName: name });
    expect(message.subject).toBe(`You are invited to join ${name} on Confab`);
    expect(message.text).toContain(`${name} invited you to join ${name} on Confab.`);
  });
});

describe("password reset email that an Admin started", () => {
  const RESET_URL = "https://chat.example.com/reset#rst_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const base = {
    to: "ada@example.com",
    workspaceName: "Acme Chat",
    memberName: "Ada Lovelace",
    adminName: "Grace Hopper",
    resetUrl: RESET_URL,
    expiresAt: EXPIRES,
  };

  it("says which Admin asked, that only the Member has the link, and that it lasts 7 days", () => {
    const message = buildAdminPasswordResetEmail(base);
    expect(message.to).toBe("ada@example.com");
    for (const part of [message.text, message.html]) {
      expect(part).toContain("Grace Hopper asked to reset the password");
      expect(part).toContain("Only you were sent this link.");
      expect(part).toContain("expires in 7 days (on ");
      expect(part).not.toContain("We do not know who asked");
      expect(part).toContain(RESET_URL);
    }
  });

  it.each(PHISHING_NAMES)("adds no other link for an Admin named with %s", (_label, name) => {
    const message = buildAdminPasswordResetEmail({ ...base, adminName: name });
    expect(linkableTokens(message.text, RESET_URL)).toEqual([]);
  });

  it("shows hostile markup in the Admin's name as escaped text", () => {
    const { html } = buildAdminPasswordResetEmail({ ...base, adminName: "<img src=x>" });
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
  });
});

describe("password reset email", () => {
  const RESET_URL = "https://chat.example.com/reset#rst_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const base = {
    to: "ada@example.com",
    workspaceName: "Acme Chat",
    memberName: "Ada Lovelace",
    resetUrl: RESET_URL,
  };
  const RESET_TAGS = [
    "!doctype", "html", "body", "div",
    "p", "strong", "/strong", "/p",
    "p", "strong", "/strong", "/p",
    "p", "a", "/a", "/p",
    "p", "/p",
    "p", "a", "/a", "/p",
    "p", "/p",
    "p", "/p",
    "/div", "/body", "/html",
  ];

  it("says nobody is known to have asked, that the link works once for an hour, and that ignoring it is safe", () => {
    const message = buildPasswordResetEmail(base);
    expect(message.to).toBe("ada@example.com");
    expect(message.subject).toBe("Reset your password in Acme Chat on Confab");
    expect(message.text).toBe(
      [
        "Hi Ada Lovelace,",
        "",
        "Someone asked to reset the password for your account in Acme Chat on Confab. We do not know who asked.",
        "",
        "If it was you, choose a new password here:",
        RESET_URL,
        "",
        "This link works once and expires in 1 hour.",
        "",
        "If it was not you, you can ignore this email. Your password has not changed, and the link does nothing unless someone opens it.",
        "",
      ].join("\n"),
    );
    expect(message.html).toContain(`href="${RESET_URL}"`);
    expect(message.html).toContain("<strong>Ada Lovelace</strong>");
    expect(message.html).toContain("<strong>Acme Chat</strong>");
    expect(message.html).toContain("expires in 1 hour");
    expect(message.html).toContain("you can ignore this email");
  });

  it("carries exactly one link, the one it was given, in the text and twice in the HTML", () => {
    const message = buildPasswordResetEmail(base);
    expect([...message.text.matchAll(/https?:\/\/\S+/g)].map((match) => match[0])).toEqual([RESET_URL]);
    expect([...message.html.matchAll(/href="([^"]*)"/g)].map((match) => match[1])).toEqual([RESET_URL, RESET_URL]);
    expect(message.subject).not.toContain("rst_");
    expect(new globalThis.URL(RESET_URL).search).toBe("");
  });

  it("adds no markup to the text part and is ASCII apart from the names", () => {
    const message = buildPasswordResetEmail(base);
    expect(message.text).not.toMatch(/[<>]/);
    expect(message.subject + message.text + message.html).toMatch(/^[\x09\x0a\x20-\x7e]*$/);
  });

  it.each(HOSTILE_NAMES)("keeps %s inert as the Workspace name and the Member's name", (_label, hostile) => {
    const message = buildPasswordResetEmail({ ...base, workspaceName: hostile, memberName: hostile });
    expect(message.html).not.toMatch(/<script/i);
    expect(message.html).not.toMatch(/<img/i);
    expect(message.html.match(/<a /g)).toHaveLength(2);
    expect(tagNames(message.html)).toEqual(RESET_TAGS);
    expect(message.subject).not.toMatch(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e]/);
    expect(message.text.split("\n")[0]).not.toMatch(/[\r\u0000-\u0008\u000b-\u001f]/);
    const built = buildMessage({
      from: { address: "noreply@confab.test", name: "Confab" },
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

  it.each(PHISHING_NAMES)("defangs %s as either name, leaving no link or address but the one allowed", (_label, hostile) => {
    const message = buildPasswordResetEmail({ ...base, workspaceName: hostile, memberName: hostile });
    for (const part of [message.subject, message.text, message.html]) {
      expect(linkableTokens(part, RESET_URL)).toEqual([]);
    }
    expect([...message.text.matchAll(/https?:\/\/\S+/g)].map((match) => match[0])).toEqual([RESET_URL]);
  });

  it.each(MAX_NAMES)("builds for %s as both names at the longest allowed length", (_label, name) => {
    expect(Array.from(name).length).toBeLessThanOrEqual(80);
    const message = buildPasswordResetEmail({ ...base, workspaceName: name, memberName: name });
    expect(message.subject.length).toBeLessThanOrEqual(300);
    expect(isWellFormed(message.subject)).toBe(true);
    expect(
      buildMessage({
        from: { address: "noreply@confab.test", name: "Confab" },
        message,
        messageIdDomain: "chat.example.com",
        now: new Date("2026-12-19T12:00:00Z"),
        token: "abcdef0123456789",
      }),
    ).toMatchObject({ ok: true });
  });

  it("clips a long Workspace name in the subject at a grapheme boundary and keeps the whole name in the body", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const message = buildPasswordResetEmail({ ...base, workspaceName: family.repeat(40) });
    expect(message.subject.endsWith(" on Confab")).toBe(true);
    expect(isWellFormed(message.subject)).toBe(true);
    const named = message.subject.slice("Reset your password in ".length, -" on Confab".length);
    expect(named.endsWith("...")).toBe(true);
    expect(named.slice(0, -3).split(family).join("")).toBe("");
  });

  it("escapes the link and falls back for names that are empty after cleaning", () => {
    const quoted = buildPasswordResetEmail({ ...base, resetUrl: 'https://x.test/reset#a"b<c' });
    expect(quoted.html).not.toContain('a"b<c');
    expect(quoted.html).toContain("a&quot;b&lt;c");
    const empty = buildPasswordResetEmail({ ...base, workspaceName: "\r\n", memberName: "\u0000" });
    expect(empty.subject).toBe("Reset your password in your Workspace on Confab");
    expect(empty.text.startsWith("Hi there,")).toBe(true);
  });
});
