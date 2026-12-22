import { describe, expect, it } from "vitest";

import { authenticatorLink, inGroupsOfFour, parseSecondStepCode } from "../../src/shared/two-factor";
import {
  base32Encode,
  generateAuthenticatorSecret,
  generateRecoveryCodes,
  hashRecoveryCode,
  matchAuthenticatorCode,
} from "../../src/worker/security/two-factor";

/** The SHA-1 key of RFC 6238, appendix B. */
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("authenticator codes", () => {
  // RFC 6238, appendix B, cut to the last 6 digits.
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ])("matches the RFC's code at second %i", async (seconds, code) => {
    expect(await matchAuthenticatorCode(RFC_SECRET, code, seconds * 1000)).toBe(
      Math.floor(seconds / 30),
    );
  });

  it("accepts the code before and after the current one, and no other", async () => {
    // 287082 belongs to the seconds 30 to 59.
    expect(await matchAuthenticatorCode(RFC_SECRET, "287082", 0)).toBe(1);
    expect(await matchAuthenticatorCode(RFC_SECRET, "287082", 89_999)).toBe(1);
    expect(await matchAuthenticatorCode(RFC_SECRET, "287082", 90_000)).toBeNull();
    expect(await matchAuthenticatorCode(RFC_SECRET, "287083", 59_000)).toBeNull();
  });

  it("encodes keys as the RFC 4648 examples do, without padding", () => {
    const encode = (text: string) => base32Encode(new TextEncoder().encode(text));
    expect(encode("f")).toBe("MY");
    expect(encode("foob")).toBe("MZXW6YQ");
    expect(encode("foobar")).toBe("MZXW6YTBOI");
  });

  it("makes a new 160-bit key each time", () => {
    expect(generateAuthenticatorSecret()).toMatch(/^[A-Z2-7]{32}$/);
    expect(generateAuthenticatorSecret()).not.toBe(generateAuthenticatorSecret());
  });
});

describe("recovery codes", () => {
  it("are ten different codes, which are read back however they are typed", async () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
    }
    const plain = codes[0]!.replaceAll("-", "").toUpperCase();
    expect(parseSecondStepCode(codes[0])).toEqual({ kind: "recovery", code: plain });
    expect(parseSecondStepCode(` ${codes[0]!.replaceAll("-", " ")}\n`)).toEqual({
      kind: "recovery",
      code: plain,
    });
    expect(await hashRecoveryCode(plain)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("what someone types", () => {
  it("reads an app code with the space that apps show and copy", () => {
    expect(parseSecondStepCode("123 456")).toEqual({ kind: "app", code: "123456" });
    expect(parseSecondStepCode("123\u00a0456 ")).toEqual({ kind: "app", code: "123456" });
    expect(parseSecondStepCode("012-345")).toEqual({ kind: "app", code: "012345" });
  });

  it.each(["", "12345", "1234567", "abcdef", "abcd-efgh-ijkl-mno1", 123456, null, undefined, " ".repeat(65)])(
    "refuses %j",
    (raw) => {
      expect(parseSecondStepCode(raw)).toBeNull();
    },
  );
});

describe("the key as people and apps get it", () => {
  it("is shown in groups of four", () => {
    expect(inGroupsOfFour("GEZDGNBVGY", " ")).toBe("GEZD GNBV GY");
  });

  it("goes into the link with the Workspace and email, escaped", () => {
    expect(
      authenticatorLink({ workspaceName: "R&D: Lab", email: "a+b@example.test", secret: RFC_SECRET }),
    ).toBe(
      `otpauth://totp/R%26D%20%20Lab:a%2Bb%40example.test?secret=${RFC_SECRET}&issuer=R%26D%20%20Lab`,
    );
  });
});
