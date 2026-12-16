import { describe, expect, it } from "vitest";

import {
  LogCapture,
  LogTimeoutError,
  PollTimeoutError,
  pollUntil,
  resolveWebSocketUrl,
  uniqueChannelSlug,
  uniqueDisplayName,
  uniqueEmail,
  uniqueHandle,
  uniqueId,
  uniquePassword,
  uniqueWorkspaceName,
} from ".";

describe("pollUntil", () => {
  it("returns the first truthy result", async () => {
    let attempts = 0;
    const result = await pollUntil(
      () => {
        attempts += 1;
        return attempts >= 3 ? { attempts } : false;
      },
      { intervalMs: 5, timeoutMs: 500, description: "third attempt" },
    );

    expect(result).toEqual({ attempts: 3 });
  });

  it("retries errors thrown by the check and reports the last one on timeout", async () => {
    const error = await pollUntil(
      () => {
        throw new Error("still warming up");
      },
      { timeoutMs: 40, intervalMs: 5, description: "the warmup" },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PollTimeoutError);
    const timeoutError = error as PollTimeoutError;
    expect(timeoutError.message).toContain("the warmup");
    expect(timeoutError.message).toContain("still warming up");
  });

  it("stops immediately when the signal aborts", async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const error = await pollUntil(
      () => {
        controller.abort(new Error("process exited"));
        return false;
      },
      { timeoutMs: 5_000, intervalMs: 100, signal: controller.signal, description: "never" },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("process exited");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});

describe("LogCapture", () => {
  it("resolves a waiter with the matching line even when chunks split it", async () => {
    const capture = new LogCapture("stdout");
    const waiting = capture.waitFor(/setup token: \w+/);

    capture.append("booting...\nsetup token: ");
    capture.append("abc123\nnext line\n");

    await expect(waiting).resolves.toBe("setup token: abc123");
    expect(capture.lines).toEqual(["booting...", "setup token: abc123", "next line"]);
  });

  it("matches output that was already captured", async () => {
    const capture = new LogCapture("stderr");
    capture.append("Listening on http://127.0.0.1:4321\n");

    await expect(capture.waitFor("Listening on")).resolves.toBe(
      "Listening on http://127.0.0.1:4321",
    );
  });

  it("rejects with the captured output when the pattern never appears", async () => {
    const capture = new LogCapture("stdout");
    capture.append("only this line\n");

    const error = await capture.waitFor("setup token", { timeoutMs: 20 }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LogTimeoutError);
    expect((error as LogTimeoutError).message).toContain("only this line");
  });
});

describe("unique identifier helpers", () => {
  it("generate unique, domain-shaped values", () => {
    const handles = Array.from({ length: 50 }, () => uniqueHandle("person"));
    expect(new Set(handles).size).toBe(handles.length);
    for (const handle of handles) {
      expect(handle).toMatch(/^[a-z0-9_-]{2,32}$/);
    }

    const emails = Array.from({ length: 20 }, () => uniqueEmail("person"));
    expect(new Set(emails).size).toBe(emails.length);
    for (const email of emails) {
      expect(email).toMatch(/^[a-z0-9_-]+@example\.test$/);
    }

    const slugs = Array.from({ length: 20 }, () => uniqueChannelSlug("My Channel"));
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) {
      expect(slug).toMatch(/^[a-z0-9-]{1,50}$/);
    }

    for (const name of Array.from({ length: 20 }, () => uniqueDisplayName())) {
      expect(name.length).toBeGreaterThanOrEqual(1);
      expect(name.length).toBeLessThanOrEqual(80);
    }

    for (const name of Array.from({ length: 20 }, () => uniqueWorkspaceName())) {
      expect(name.length).toBeGreaterThanOrEqual(1);
      expect(name.length).toBeLessThanOrEqual(80);
    }

    const ids = Array.from({ length: 20 }, () => uniqueId("msg"));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^msg-[a-f0-9]+-[a-z0-9]+$/);
    }

    for (const password of Array.from({ length: 20 }, () => uniquePassword())) {
      expect(password.length).toBeGreaterThanOrEqual(12);
    }
  });
});

describe("resolveWebSocketUrl", () => {
  it("maps HTTP origins to WebSocket origins and preserves paths", () => {
    expect(resolveWebSocketUrl("http://127.0.0.1:4000", "/ws")).toBe("ws://127.0.0.1:4000/ws");
    expect(resolveWebSocketUrl("https://chat.example.test/", "/ws?x=1")).toBe(
      "wss://chat.example.test/ws?x=1",
    );
    expect(resolveWebSocketUrl("http://127.0.0.1:4000", "wss://other.example/stream")).toBe(
      "wss://other.example/stream",
    );
  });
});
