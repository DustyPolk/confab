import { describe, expect, it } from "vitest";

import { isAddrSpec } from "../../src/worker/mail/address";
import { normalizeEmail, validateEmail } from "../../src/shared/validation";

/**
 * Every address the app accepts for an account or an invite must be mailable,
 * so the two validators must give the same answer. Each row is
 * [address, whether both accept it after normalization].
 */
const TABLE: ReadonlyArray<readonly [string, boolean]> = [
  ["ada@example.com", true],
  ["Ada.Lovelace+invite@Sub.Example.CO.UK", true],
  ["o'brien@example.org", true],
  ["a@b.co", true],
  ["a@xn--e1afmkfd.xn--p1ai", true],
  ["a@a-b.example.com", true],
  ["a@1.example.com", true],
  ["a@example.c0m", true],
  ["a@e.123", false],
  ["a@1.2.3.4", false],
  ["a@192.168.0.1", false],
  ["a@example.1", false],
  ["a@[127.0.0.1]", false],
  ["a@[::1]", false],
  ["a@localhost", false],
  ["a@example", false],
  ["a@example.com.", false],
  ["a@.example.com", false],
  ["a@example..com", false],
  ["a@-example.com", false],
  ["a@example-.com", false],
  ["a@exa_mple.com", false],
  ["a@" + "a".repeat(64) + ".com", false],
  ["a".repeat(64) + "@example.com", true],
  ["a".repeat(65) + "@example.com", false],
  [".a@example.com", false],
  ["a.@example.com", false],
  ["a..b@example.com", false],
  ["a b@example.com", false],
  ["a@exa mple.com", false],
  ["a@@example.com", false],
  ["a@b@example.com", false],
  ["@example.com", false],
  ["a@", false],
  ["a", false],
  ["", false],
  ["<a@example.com>", false],
  ["a@example.com>", false],
  ["a@example.com,b@example.com", false],
  ["a@example.com;b@example.com", false],
  ["\"a b\"@example.com", false],
  ["a(comment)@example.com", false],
  ["ädä@example.com", false],
  ["a@例え.jp", false],
  ["a@example.com\r\nDATA", false],
  ["a@example.com\u0000", false],
  ["a\u0000@example.com", false],
  ["a@example.com\u007f", false],
];

describe("one email definition for accounts, invites and mail", () => {
  it.each(TABLE)("%j: the app and the mail module agree (%s)", (address, accepted) => {
    const normalized = normalizeEmail(address);
    expect(validateEmail(address).ok, "validateEmail").toBe(accepted);
    expect(isAddrSpec(normalized), "isAddrSpec").toBe(accepted);
  });

  it("never accepts an address for an account that the mail module would refuse to send to", () => {
    for (const [address] of TABLE) {
      const result = validateEmail(address);
      if (result.ok) {
        expect(isAddrSpec(result.value), address).toBe(true);
      }
    }
  });
});
