import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const reference = readFileSync(new URL("../../docs/v1-feature-reference.md", import.meta.url), "utf8");
const api = readFileSync(new URL("../../src/shared/api.ts", import.meta.url), "utf8");
const inviteRoutes = readFileSync(new URL("../../src/worker/routes/invites.ts", import.meta.url), "utf8");

function row(prefix: string): string {
  const found = reference.split("\n").find((line) => line.startsWith(prefix));
  if (found === undefined) {
    throw new Error(`no route row starts with ${prefix}`);
  }
  return found;
}

describe("the email routes in docs/v1-feature-reference.md", () => {
  it("gives the resend route the status the handler returns", () => {
    const status = /handleAdminInviteResend[\s\S]*?jsonResponse\(responseBody, \{ status: (\d+) \}\)/.exec(inviteRoutes)?.[1];
    expect(status).toBe("201");
    expect(row("| `POST /api/admin/invites/:inviteId/resend`")).toContain(`Returns \`${status ?? ""} {`);
  });

  it("gives the test email route a plain 200", () => {
    expect(row("| `POST /api/admin/email/test`")).toContain('Returns `200 { "recipient", "delivery" }`');
  });

  it("lists exactly the failure reasons the API can return", () => {
    const union = /export type EmailFailureReason =([\s\S]*?);/.exec(api)?.[1] ?? "";
    const inCode = [...union.matchAll(/\| "([a-z_]+)"/g)].map((match) => match[1]).sort();
    const section = /Reasons are([\s\S]*?); the API never returns/.exec(reference)?.[1] ?? "";
    const inDocs = [...section.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]).sort();
    expect(inCode.length).toBeGreaterThan(5);
    expect(inDocs).toEqual(inCode);
  });
});
