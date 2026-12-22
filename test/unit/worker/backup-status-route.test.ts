import { describe, expect, it, vi } from "vitest";

import type { Env } from "../../../src/worker/env";
import { handleBackupStatusPost } from "../../../src/worker/routes/backup-status";
import * as tokens from "../../../src/worker/security/tokens";

vi.mock("../../../src/worker/security/tokens", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/worker/security/tokens")>();
  return { ...original, constantTimeEqualStrings: vi.fn(() => false) };
});

// The integration tests prove who is refused. This one proves what decides it, which no response can show.
describe("backup status token comparison", () => {
  it("compares the SHA-256 of the presented token through constantTimeEqualStrings, and obeys its answer", async () => {
    const token = "backup-status-token-0123456789abcdefghij";
    const hash = await tokens.sha256Hex(token);
    const request = new Request("http://workerd:8787/api/internal/backup-status", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
    const context = { exports: { Workspace: { getByName: () => { throw new Error("the token was accepted"); } } } };

    const response = await handleBackupStatusPost(request, { BACKUP_STATUS_TOKEN_SHA256: hash } as Env, context as unknown as ExecutionContext);

    expect(response.status).toBe(404);
    expect(tokens.constantTimeEqualStrings).toHaveBeenCalledWith(hash, hash);
  });
});
