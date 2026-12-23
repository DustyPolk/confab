import { describe, expect, it } from "vitest";

import {
  parseContentLengthHeader,
  readBoundedBytes,
  readBoundedJsonObject,
} from "../../src/worker/http-body";

function streamRequest(
  chunks: readonly Uint8Array[],
  options: {
    headers?: Record<string, string>;
    errorAfterChunks?: Error;
    keepOpen?: boolean;
    onCancel?: () => void;
  } = {},
): Request {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
        return;
      }
      if (options.errorAfterChunks !== undefined) {
        controller.error(options.errorAfterChunks);
        return;
      }
      if (!options.keepOpen) {
        controller.close();
      }
    },
    cancel() {
      options.onCancel?.();
    },
  });
  return new Request("https://chat.example.test/api/test", {
    method: "POST",
    headers: options.headers,
    body,
    duplex: "half",
  });
}

describe("parseContentLengthHeader", () => {
  it("distinguishes absent, valid non-negative safe integers, and malformed values", () => {
    expect(parseContentLengthHeader(null)).toEqual({ status: "absent" });
    expect(parseContentLengthHeader("0")).toEqual({ status: "ok", bytes: 0 });
    expect(parseContentLengthHeader("  42  ")).toEqual({ status: "ok", bytes: 42 });
    expect(parseContentLengthHeader(String(Number.MAX_SAFE_INTEGER))).toEqual({
      status: "ok",
      bytes: Number.MAX_SAFE_INTEGER,
    });
    for (const invalid of ["", "   ", "-1", "+5", "1.5", "10, 10", "abc", "9007199254740993"]) {
      expect(parseContentLengthHeader(invalid), `raw=${JSON.stringify(invalid)}`).toEqual({
        status: "invalid",
      });
    }
  });
});

describe("readBoundedBytes", () => {
  it("reads single-chunk and multi-chunk bodies up to the exact maxBytes boundary", async () => {
    const req = streamRequest([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])], {
      headers: { "content-length": "5" },
    });
    expect(await readBoundedBytes(req, 5)).toEqual({
      status: "ok",
      bytes: new Uint8Array([1, 2, 3, 4, 5]),
    });

    const chunked = streamRequest([new Uint8Array([9, 8])]);
    expect(await readBoundedBytes(chunked, 2)).toEqual({
      status: "ok",
      bytes: new Uint8Array([9, 8]),
    });
  });

  it("returns empty for null bodies, empty streams, and Content-Length: 0", async () => {
    const noBody = new Request("https://chat.example.test/api/test", { method: "POST" });
    expect(await readBoundedBytes(noBody, 16)).toEqual({ status: "empty" });

    const zeroHeader = streamRequest([], { headers: { "content-length": "0" } });
    expect(await readBoundedBytes(zeroHeader, 16)).toEqual({ status: "empty" });

    const emptyChunked = streamRequest([new Uint8Array(0)]);
    expect(await readBoundedBytes(emptyChunked, 16)).toEqual({ status: "empty" });
  });

  it("rejects declared Content-Length exceeding maxBytes as too_large", async () => {
    const req = streamRequest([new Uint8Array(4)], {
      headers: { "content-length": "100" },
    });
    expect(await readBoundedBytes(req, 50)).toEqual({ status: "too_large" });
  });

  it("cancels an open chunked stream immediately once bytes exceed maxBytes without waiting for EOF", async () => {
    let cancelled = false;
    const req = streamRequest([new Uint8Array(4), new Uint8Array(4)], {
      keepOpen: true,
      onCancel() {
        cancelled = true;
      },
    });
    expect(await readBoundedBytes(req, 6)).toEqual({ status: "too_large" });
    expect(cancelled).toBe(true);
  });

  it("rejects malformed Content-Length headers as invalid", async () => {
    for (const badHeader of ["-1", "1.5", "abc", "", "9007199254740993"]) {
      const req = streamRequest([new Uint8Array([1])], {
        headers: { "content-length": badHeader },
      });
      expect(await readBoundedBytes(req, 100), `header=${JSON.stringify(badHeader)}`).toEqual({
        status: "invalid",
      });
    }
  });

  it("rejects truncated and over-delivered streams whose byte count disagrees with Content-Length", async () => {
    const truncated = streamRequest([new Uint8Array([1, 2, 3])], {
      headers: { "content-length": "10" },
    });
    expect(await readBoundedBytes(truncated, 100)).toEqual({ status: "invalid" });

    const nullWithDeclared = new Request("https://chat.example.test/api/test", {
      method: "POST",
      headers: { "content-length": "5" },
    });
    expect(await readBoundedBytes(nullWithDeclared, 100)).toEqual({ status: "invalid" });

    const overDelivered = streamRequest([new Uint8Array(4), new Uint8Array(4)], {
      headers: { "content-length": "5" },
    });
    expect(await readBoundedBytes(overDelivered, 100)).toEqual({ status: "invalid" });
  });

  it("returns invalid when the request stream errors mid-read", async () => {
    const errored = streamRequest([new Uint8Array([1, 2])], {
      errorAfterChunks: new Error("connection reset"),
    });
    expect(await readBoundedBytes(errored, 100)).toEqual({ status: "invalid" });
  });
});

describe("readBoundedJsonObject", () => {
  it("decodes split multi-byte UTF-8 chunks and enforces raw UTF-8 byte limits", async () => {
    const encoded = new TextEncoder().encode(JSON.stringify({ body: "Hello 😀 world" }));
    const emojiOffset = encoded.indexOf(0xf0);
    expect(emojiOffset).toBeGreaterThan(0);

    const splitReq = streamRequest([
      encoded.subarray(0, emojiOffset + 2),
      encoded.subarray(emojiOffset + 2),
    ]);
    const okResult = await readBoundedJsonObject(splitReq, 1024);
    expect(okResult).toEqual({ ok: true, value: { body: "Hello 😀 world" } });

    // 10 '€' chars = 10 UTF-16 code units but 30 UTF-8 bytes; total JSON is > 32 bytes.
    const utf8Encoded = new TextEncoder().encode(JSON.stringify({ x: "€".repeat(10) }));
    expect(utf8Encoded.byteLength).toBeGreaterThan(32);
    const overUtf8 = await readBoundedJsonObject(streamRequest([utf8Encoded]), 32);
    expect(overUtf8.ok).toBe(false);
    if (!overUtf8.ok) {
      expect(overUtf8.status).toBe(413);
      expect(overUtf8.code).toBe("payload_too_large");
    }
  });

  it("takes JSON from a form's payload field only when allowed", async () => {
    const form = () =>
      new Request("https://chat.example.test/api/hooks/x", {
        method: "POST",
        body: new URLSearchParams({ payload: '{"a":"1 & 2+é"}' }),
      });
    expect(await readBoundedJsonObject(form(), 1024, { allowForm: true })).toEqual({
      ok: true,
      value: { a: "1 & 2+é" },
    });
    expect(await readBoundedJsonObject(form(), 1024)).toMatchObject({ ok: false, status: 400 });
    expect(await readBoundedJsonObject(form(), 16, { allowForm: true })).toMatchObject({
      ok: false,
      status: 413,
    });
  });

  it("handles allowEmpty, non-object JSON, malformed JSON, and truncated streams cleanly", async () => {
    const emptyAllowed = await readBoundedJsonObject(
      new Request("https://chat.example.test/api/test", { method: "POST" }),
      1024,
      { allowEmpty: true },
    );
    expect(emptyAllowed).toEqual({ ok: true, value: {} });

    const emptyRejected = await readBoundedJsonObject(
      new Request("https://chat.example.test/api/test", { method: "POST" }),
      1024,
    );
    expect(emptyRejected.ok).toBe(false);
    if (!emptyRejected.ok) {
      expect(emptyRejected.status).toBe(400);
      expect(emptyRejected.code).toBe("invalid_json");
    }

    const arrayJson = await readBoundedJsonObject(
      streamRequest([new TextEncoder().encode("[1, 2, 3]")]),
      1024,
    );
    expect(arrayJson.ok).toBe(false);
    if (!arrayJson.ok) {
      expect(arrayJson.status).toBe(400);
      expect(arrayJson.code).toBe("invalid_json");
    }

    const truncatedJson = await readBoundedJsonObject(
      streamRequest([new TextEncoder().encode('{"a":1}')], {
        headers: { "content-length": "20" },
      }),
      1024,
    );
    expect(truncatedJson.ok).toBe(false);
    if (!truncatedJson.ok) {
      expect(truncatedJson.status).toBe(400);
      expect(truncatedJson.code).toBe("invalid_json");
    }
  });

  it("cancels an open oversized chunked JSON stream immediately and returns 413", async () => {
    let cancelled = false;
    const req = streamRequest(
      [
        new TextEncoder().encode('{"body":"' + "a".repeat(20)),
        new TextEncoder().encode("b".repeat(20) + '"}'),
      ],
      {
        keepOpen: true,
        onCancel() {
          cancelled = true;
        },
      },
    );
    const result = await readBoundedJsonObject(req, 32);
    expect(result).toEqual({
      ok: false,
      status: 413,
      code: "payload_too_large",
      message: "Request body is too large.",
    });
    expect(cancelled).toBe(true);
  });

  it("handles whitespace-only JSON with allowEmpty and rejects primitive/null/malformed JSON", async () => {
    const whitespaceAllowed = await readBoundedJsonObject(
      streamRequest([new TextEncoder().encode("   \n\t  ")]),
      1024,
      { allowEmpty: true },
    );
    expect(whitespaceAllowed).toEqual({ ok: true, value: {} });

    const whitespaceRejected = await readBoundedJsonObject(
      streamRequest([new TextEncoder().encode("   \n\t  ")]),
      1024,
    );
    expect(whitespaceRejected).toEqual({
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "Request body must be valid JSON.",
    });

    for (const nonObject of ["null", "42", '"hello"', "true"]) {
      const result = await readBoundedJsonObject(
        streamRequest([new TextEncoder().encode(nonObject)]),
        1024,
      );
      expect(result, nonObject).toEqual({
        ok: false,
        status: 400,
        code: "invalid_json",
        message: "Request body must be a JSON object.",
      });
    }

    const malformed = await readBoundedJsonObject(
      streamRequest([new TextEncoder().encode('{"unterminated": ')]),
      1024,
    );
    expect(malformed).toEqual({
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "Request body must be valid JSON.",
    });
  });

  it("drains moderately oversized declared payloads before returning too_large, but skips draining abusive multi-MB declarations", async () => {
    let chunksRead = 0;
    const moderateBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksRead < 2) {
          chunksRead += 1;
          controller.enqueue(new Uint8Array(32));
        } else {
          controller.close();
        }
      },
    });
    const moderateReq = new Request("https://chat.example.test/api/test", {
      method: "POST",
      headers: { "content-length": "64" },
      body: moderateBody,
      duplex: "half",
    });
    expect(await readBoundedBytes(moderateReq, 32)).toEqual({ status: "too_large" });
    expect(moderateReq.bodyUsed).toBe(true);
    expect(chunksRead).toBe(2);

    const hugeBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
      },
    });
    const hugeReq = new Request("https://chat.example.test/api/test", {
      method: "POST",
      headers: { "content-length": String(10 * 1024 * 1024) },
      body: hugeBody,
      duplex: "half",
    });
    expect(await readBoundedBytes(hugeReq, 32)).toEqual({ status: "too_large" });
    expect(hugeReq.bodyUsed).toBe(false);
    await hugeBody.cancel();
  });
});
