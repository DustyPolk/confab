import { describe, expect, it } from "vitest";

import { isAddrSpec, parseSender } from "../../src/worker/mail/address";
import { buildMessage, MAX_MESSAGE_BYTES, type BuildInput } from "../../src/worker/mail/message";
import { dotStuff, encodeQuotedPrintable, formatMailDate } from "../../src/worker/mail/mime";

const NOW = new Date("2026-12-19T12:00:00Z");
const TOKEN = "abcdef0123456789";

function input(overrides: {
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
  fromName?: string | null;
  fromAddress?: string;
}): BuildInput {
  return {
    from: { address: overrides.fromAddress ?? "noreply@confab.test", name: overrides.fromName ?? null },
    message: {
      to: overrides.to ?? "ada@example.com",
      subject: overrides.subject ?? "Hello",
      text: overrides.text ?? "Plain",
      html: overrides.html ?? "<p>Html</p>",
    },
    messageIdDomain: "chat.example.com",
    now: NOW,
    token: TOKEN,
  };
}

function build(overrides: Parameters<typeof input>[0]): string {
  const result = buildMessage(input(overrides));
  if (!result.ok) {
    throw new Error(`build failed on ${result.field}`);
  }
  return result.raw;
}

function headerBlock(raw: string): string {
  return raw.slice(0, raw.indexOf("\r\n\r\n"));
}

/** Header lines with folding undone. */
function unfoldedHeaders(raw: string): string[] {
  return headerBlock(raw).replace(/\r\n[ \t]/g, " ").split("\r\n");
}

function decodeQuotedPrintable(value: string): string {
  const joined = value.replace(/=\r\n/g, "");
  const bytes: number[] = [];
  for (let index = 0; index < joined.length; index += 1) {
    if (joined[index] === "=") {
      bytes.push(Number.parseInt(joined.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(joined.charCodeAt(index));
    }
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

function decodeEncodedWords(value: string): string {
  return value
    .split(/\s+/)
    .map((word) => {
      const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word);
      return match === null ? word : Buffer.from(match[1] ?? "", "base64").toString("utf8");
    })
    .join("");
}

describe("buildMessage", () => {
  it("builds the exact message for a plain ASCII invite", () => {
    expect(build({ fromName: "Confab", subject: "You are invited", text: "Hi Ada\n", html: "<p>Hi Ada</p>" })).toBe(
      [
        "Date: Sat, 19 Dec 2026 12:00:00 +0000",
        "From: Confab <noreply@confab.test>",
        "To: <ada@example.com>",
        "Subject: You are invited",
        "Message-ID: <abcdef0123456789@chat.example.com>",
        "MIME-Version: 1.0",
        "Auto-Submitted: auto-generated",
        'Content-Type: multipart/alternative; boundary="confab-abcdef0123456789"',
        "",
        "--confab-abcdef0123456789",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "Hi Ada",
        "",
        "--confab-abcdef0123456789",
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "<p>Hi Ada</p>",
        "--confab-abcdef0123456789--",
        "",
      ].join("\r\n"),
    );
  });

  it("uses CRLF for every line break and never a bare LF or CR", () => {
    const raw = build({ text: "a\nb\rc\r\nd", html: "x\ny", subject: "s" });
    expect(raw.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });

  it("keeps every header line within 78 characters, folding long subjects", () => {
    const longAscii = Array.from({ length: 30 }, (_, index) => `word${index}`).join(" ");
    const longUnicode = "Ünïcödé ✓ ".repeat(20);
    for (const subject of [longAscii, longUnicode, "x".repeat(200)]) {
      const raw = build({ subject, fromName: "Éclair ".repeat(8).trim() });
      for (const line of headerBlock(raw).split("\r\n")) {
        expect(line.length).toBeLessThanOrEqual(78);
      }
    }
  });

  it("round-trips a non-ASCII subject through RFC 2047 encoded-words", () => {
    const subject = "Join Zoë’s Workspace — 日本語 ✓ 😀 with a long tail to force folding across lines";
    const raw = build({ subject });
    const header = unfoldedHeaders(raw).find((line) => line.startsWith("Subject: "));
    expect(header).toMatch(/^Subject: =\?UTF-8\?B\?/);
    expect(decodeEncodedWords((header ?? "").slice("Subject: ".length))).toBe(subject);
  });

  it("encodes a non-ASCII display name and quotes an ASCII one that needs it", () => {
    const encoded = unfoldedHeaders(build({ fromName: "Café Confab" })).find((line) => line.startsWith("From: "));
    expect(encoded).toMatch(/^From: =\?UTF-8\?B\?[^ ]+\?= <noreply@confab\.test>$/);
    expect(decodeEncodedWords((encoded ?? "").slice(6, encoded?.indexOf(" <noreply"))).trim()).toBe("Café Confab");

    const quoted = unfoldedHeaders(build({ fromName: 'The "Team", Inc.' })).find((line) => line.startsWith("From: "));
    expect(quoted).toBe('From: "The \\"Team\\", Inc." <noreply@confab.test>');

    const bare = unfoldedHeaders(build({ fromName: "Confab Chat" })).find((line) => line.startsWith("From: "));
    expect(bare).toBe("From: Confab Chat <noreply@confab.test>");
  });

  it("puts the APP_URL host in the Message-ID and Date in RFC 5322 form", () => {
    const raw = build({});
    expect(raw).toContain("Message-ID: <abcdef0123456789@chat.example.com>\r\n");
    expect(raw).toContain("Date: Sat, 19 Dec 2026 12:00:00 +0000\r\n");
    expect(formatMailDate(new Date("2027-01-05T03:04:05Z"))).toBe("Tue, 05 Jan 2027 03:04:05 +0000");
  });

  it("encodes both bodies as quoted-printable that decodes back, within 76 columns", () => {
    const text = `Unicode: café ✓ 😀\n.starts with a dot\nequals = sign\ntrailing space \n${"y".repeat(300)}\n`;
    const raw = build({ text });
    const parts = raw.split("--confab-abcdef0123456789");
    const body = (parts[1] ?? "").split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, "");
    expect(decodeQuotedPrintable(body)).toBe(text.replace(/\n/g, "\r\n"));
    for (const line of body.split("\r\n")) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });

  it("builds a message the dot-stuffing layer can carry without ending early", () => {
    const raw = build({ text: "before\n.\nQUIT\n.\n", html: ".\n" });
    const wire = dotStuff(raw);
    expect(wire).not.toContain("\r\n.\r\n");
    expect(wire.replace(/(^|\r\n)\.\./g, "$1.")).toBe(raw);
  });

  it("rejects a message larger than the limit", () => {
    const big = "é".repeat(60_000);
    expect(MAX_MESSAGE_BYTES).toBe(256 * 1024);
    expect(buildMessage(input({ text: big, html: big }))).toEqual({ ok: false, field: "message" });
    expect(buildMessage(input({ text: "x".repeat(100_001) }))).toEqual({ ok: false, field: "text" });
  });
});

describe("header and envelope injection", () => {
  const injectedSubjects = [
    "Join us\r\nBcc: evil@example.com",
    "Join us\nBcc: evil@example.com",
    "Join us\rBcc: evil@example.com",
    "Join us\u0000Bcc: evil@example.com",
    "Join us\r\n\r\n<script>alert(1)</script>",
    "Join us\u007f",
    "Join\tus",
  ];

  it.each(injectedSubjects)("rejects control characters in a subject (%j)", (subject) => {
    expect(buildMessage(input({ subject }))).toEqual({ ok: false, field: "subject" });
  });

  it.each([
    "Evil\r\nBcc: evil@example.com",
    "Evil\nX-Injected: yes",
    "Evil\u0000",
  ])("rejects control characters in a display name (%j)", (fromName) => {
    expect(buildMessage(input({ fromName }))).toEqual({ ok: false, field: "from" });
    expect(parseSender(`${fromName} <noreply@confab.test>`)).toBeNull();
  });

  const injectedRecipients = [
    "ada@example.com\r\nBcc: evil@example.com",
    "ada@example.com\nRCPT TO:<evil@example.com>",
    "ada@example.com>\r\nRCPT TO:<evil@example.com",
    "ada@example.com>\r\nDATA\r\n",
    "ada@example.com\u0000",
    "ada@example.com, evil@example.com",
    "ada@example.com;evil@example.com",
    "<ada@example.com>",
    "Ada <ada@example.com>",
    '"ada, evil"@example.com',
    "ada @example.com",
    " ada@example.com",
    "ada@example.com ",
    "ada@@example.com",
    "ada@example.com@evil.test",
    "ada(comment)@example.com",
    "ada@[127.0.0.1]",
    "ada@localhost",
    "ada@例え.jp",
    "ädä@example.com",
    "",
  ];

  it.each(injectedRecipients)("rejects a recipient that is not one addr-spec (%j)", (to) => {
    expect(buildMessage(input({ to }))).toEqual({ ok: false, field: "to" });
    expect(isAddrSpec(to)).toBe(false);
  });

  it("accepts ordinary addresses, including plus tags and apostrophes", () => {
    for (const to of ["ada@example.com", "ada.lovelace+invite@sub.example.co.uk", "o'brien@example.org"]) {
      expect(isAddrSpec(to)).toBe(true);
      expect(buildMessage(input({ to })).ok).toBe(true);
    }
  });

  it("rejects an invalid sender address and a body with a NUL", () => {
    expect(buildMessage(input({ fromAddress: "noreply@confab.test\r\nBcc: x@y.test" }))).toEqual({
      ok: false,
      field: "from",
    });
    expect(buildMessage(input({ text: "a\u0000b" }))).toEqual({ ok: false, field: "text" });
    expect(buildMessage(input({ html: "a\u0000b" }))).toEqual({ ok: false, field: "html" });
  });

  it("never lets a body line terminate the SMTP DATA section", () => {
    const hostile = "x\r\n.\r\nMAIL FROM:<evil@example.com>\r\n.\r\n";
    const wire = dotStuff(build({ text: hostile, html: hostile }));
    expect(wire.indexOf("\r\n.\r\n")).toBe(-1);
  });
});

describe("parseSender", () => {
  it("accepts a bare address, a display name, and a quoted display name", () => {
    expect(parseSender("noreply@confab.test")).toEqual({ address: "noreply@confab.test", name: null });
    expect(parseSender("Confab Chat <noreply@confab.test>")).toEqual({
      address: "noreply@confab.test",
      name: "Confab Chat",
    });
    expect(parseSender('"Café Confab" <noreply@confab.test>')).toEqual({
      address: "noreply@confab.test",
      name: "Café Confab",
    });
    expect(parseSender("<noreply@confab.test>")).toEqual({ address: "noreply@confab.test", name: null });
  });

  it.each(["", "Confab", "a@b", "Confab <a@b.test> <c@d.test>", "Confab <a@b.test>, <c@d.test>", "Confab <noreply@confab.test"])(
    "rejects %j",
    (value) => {
      expect(parseSender(value)).toBeNull();
    },
  );
});

describe("encodeQuotedPrintable", () => {
  it("encodes equals signs, non-ASCII bytes, and trailing white space", () => {
    expect(encodeQuotedPrintable("a=b é \t")).toBe("a=3Db =C3=A9=20=09");
  });

  it("breaks long lines with soft breaks that decode to the original", () => {
    const value = `${"é".repeat(60)} end`;
    const encoded = encodeQuotedPrintable(value);
    expect(encoded).toContain("=\r\n");
    expect(decodeQuotedPrintable(encoded)).toBe(value);
    for (const line of encoded.split("\r\n")) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });
});
