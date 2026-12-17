import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MAX_AVATAR_BYTES } from "../../src/shared/avatar";
import {
  deleteAttachmentObject,
  deleteQueuedObjectKeys,
  getAttachmentDownload,
  getAvatarDownload,
  probeAttachmentStorage,
  putAttachmentStream,
  putAvatarBytes,
  type AttachmentR2Bucket,
  type AttachmentR2Object,
  type AttachmentR2ObjectBody,
} from "../../src/worker/storage/attachments";

class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expectedLength: number) {
    if (!Number.isInteger(expectedLength) || expectedLength < 0) {
      throw new TypeError("FixedLengthStream expectedLength must be a non-negative integer.");
    }
    let written = 0;
    super({
      transform(chunk, controller) {
        written += chunk.byteLength;
        if (written > expectedLength) {
          controller.error(new TypeError("FixedLengthStream received more bytes than expected."));
          return;
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (written !== expectedLength) {
          controller.error(new TypeError("FixedLengthStream ended before reaching expected length."));
        }
      },
    });
  }
}

interface InMemoryR2Options {
  failPut?: boolean;
  shortPutSize?: number;
  nullPut?: boolean;
  failHead?: Error;
  failDeleteOnce?: Set<string>;
}

interface InMemoryR2Bucket extends AttachmentR2Bucket {
  readonly objects: Map<string, Uint8Array>;
  readonly operations: Array<{ op: "put" | "get" | "delete" | "head"; key: string }>;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function streamFromChunks(chunks: readonly Uint8Array[], errorAfterChunks?: Error): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
        return;
      }
      if (errorAfterChunks !== undefined) {
        controller.error(errorAfterChunks);
        return;
      }
      controller.close();
    },
  });
}

function createInMemoryR2Bucket(options: InMemoryR2Options = {}): InMemoryR2Bucket {
  const objects = new Map<string, Uint8Array>();
  const operations: InMemoryR2Bucket["operations"] = [];

  return {
    objects,
    operations,
    async put(key, value): Promise<AttachmentR2Object | null> {
      operations.push({ op: "put", key });
      if (options.failPut) {
        throw new Error("simulated R2 put failure");
      }
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : await readStreamBytes(value);
      if (options.nullPut) {
        return null;
      }
      objects.set(key, bytes);
      return { size: options.shortPutSize ?? bytes.byteLength };
    },
    async get(key): Promise<AttachmentR2ObjectBody | null> {
      operations.push({ op: "get", key });
      const bytes = objects.get(key);
      if (bytes === undefined) {
        return null;
      }
      return {
        size: bytes.byteLength,
        body: streamFromChunks([new Uint8Array(bytes)]),
      };
    },
    async delete(key): Promise<void> {
      operations.push({ op: "delete", key });
      if (options.failDeleteOnce?.has(key)) {
        options.failDeleteOnce.delete(key);
        throw new Error(`simulated delete failure for ${key}`);
      }
      objects.delete(key);
    },
    async head(key): Promise<AttachmentR2Object | null> {
      operations.push({ op: "head", key });
      if (options.failHead !== undefined) {
        throw options.failHead;
      }
      const bytes = objects.get(key);
      return bytes === undefined ? null : { size: bytes.byteLength };
    },
  };
}

describe("local-R2 storage module (ADR-0005)", () => {
  const originalFixedLength = (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;

  beforeEach(() => {
    (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = TestFixedLengthStream;
  });

  afterEach(() => {
    if (originalFixedLength === undefined) {
      delete (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
    } else {
      (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = originalFixedLength;
    }
  });

  describe("putAttachmentStream", () => {
    it("streams multi-chunk bytes into R2 when actual size matches declaredLength", async () => {
      const bucket = createInMemoryR2Bucket();
      const chunkA = new Uint8Array([1, 2, 3, 4]);
      const chunkB = new Uint8Array([5, 6, 7]);

      const result = await putAttachmentStream(bucket, {
        objectKey: "obj_ok",
        body: streamFromChunks([chunkA, chunkB]),
        declaredLength: 7,
        maxBytes: 16,
      });

      expect(result).toEqual({ status: "stored" });
      expect(bucket.objects.get("obj_ok")).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
    });

    it("rejects declaredLength exceeding maxBytes before touching R2", async () => {
      const bucket = createInMemoryR2Bucket();
      const result = await putAttachmentStream(bucket, {
        objectKey: "obj_declared_over",
        body: streamFromChunks([new Uint8Array([1, 2, 3])]),
        declaredLength: 100,
        maxBytes: 50,
      });

      expect(result).toEqual({ status: "exceeded_limit" });
      expect(bucket.operations).toEqual([]);
      expect(bucket.objects.size).toBe(0);
    });

    it("rejects zero, negative, or non-integer declaredLength before touching R2", async () => {
      for (const badLength of [0, -1, 1.5, Number.NaN]) {
        const bucket = createInMemoryR2Bucket();
        const result = await putAttachmentStream(bucket, {
          objectKey: "obj_bad_len",
          body: streamFromChunks([]),
          declaredLength: badLength,
          maxBytes: 100,
        });
        expect(result, `declaredLength=${String(badLength)}`).toEqual({ status: "incomplete" });
        expect(bucket.operations).toEqual([]);
      }
    });

    it("rejects a stream that delivers more bytes than declaredLength with exceeded_limit", async () => {
      const bucket = createInMemoryR2Bucket();
      const result = await putAttachmentStream(bucket, {
        objectKey: "obj_over",
        body: streamFromChunks([new Uint8Array(6), new Uint8Array(6)]),
        declaredLength: 10,
        maxBytes: 100,
      });

      expect(result).toEqual({ status: "exceeded_limit" });
      expect(bucket.objects.has("obj_over")).toBe(false);
    });

    it("rejects a truncated stream that ends before declaredLength with incomplete", async () => {
      const bucket = createInMemoryR2Bucket();
      const result = await putAttachmentStream(bucket, {
        objectKey: "obj_short",
        body: streamFromChunks([new Uint8Array([1, 2, 3])]),
        declaredLength: 10,
        maxBytes: 100,
      });

      expect(result).toEqual({ status: "incomplete" });
      expect(bucket.objects.has("obj_short")).toBe(false);
    });

    it("rejects when the upstream body stream errors mid-transfer", async () => {
      const bucket = createInMemoryR2Bucket();
      const result = await putAttachmentStream(bucket, {
        objectKey: "obj_err",
        body: streamFromChunks([new Uint8Array([1, 2])], new Error("client disconnect")),
        declaredLength: 5,
        maxBytes: 100,
      });

      expect(result).toEqual({ status: "incomplete" });
      expect(bucket.objects.has("obj_err")).toBe(false);
    });

    it("rejects with incomplete when R2 put fails, returns null, or reports a mismatched size", async () => {
      for (const options of [
        { failPut: true },
        { nullPut: true },
        { shortPutSize: 2 },
      ]) {
        const bucket = createInMemoryR2Bucket(options);
        const result = await putAttachmentStream(bucket, {
          objectKey: "obj_r2_fault",
          body: streamFromChunks([new Uint8Array([1, 2, 3, 4])]),
          declaredLength: 4,
          maxBytes: 100,
        });
        expect(result).toEqual({ status: "incomplete" });
      }
    });
  });

  describe("putAvatarBytes", () => {
    it("stores bounded Avatar bytes into local R2", async () => {
      const bucket = createInMemoryR2Bucket();
      const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const result = await putAvatarBytes(bucket, {
        objectKey: "avtobj_1",
        bytes: payload,
      });

      expect(result).toEqual({ status: "stored" });
      expect(bucket.objects.get("avtobj_1")).toEqual(payload);
    });

    it("rejects empty and oversized Avatar payloads without touching R2", async () => {
      const bucket = createInMemoryR2Bucket();

      expect(
        await putAvatarBytes(bucket, {
          objectKey: "avtobj_empty",
          bytes: new Uint8Array(0),
        }),
      ).toEqual({ status: "empty" });

      expect(
        await putAvatarBytes(bucket, {
          objectKey: "avtobj_too_big",
          bytes: new Uint8Array(MAX_AVATAR_BYTES + 1),
        }),
      ).toEqual({ status: "exceeded_limit" });

      expect(
        await putAvatarBytes(bucket, {
          objectKey: "avtobj_custom_cap",
          bytes: new Uint8Array(11),
          maxBytes: 10,
        }),
      ).toEqual({ status: "exceeded_limit" });

      expect(bucket.operations).toEqual([]);
    });

    it("returns failed when R2 put throws, returns null, or reports a mismatched size", async () => {
      const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
      for (const options of [{ failPut: true }, { nullPut: true }, { shortPutSize: 1 }]) {
        const bucket = createInMemoryR2Bucket(options);
        expect(
          await putAvatarBytes(bucket, { objectKey: "avtobj_fault", bytes: payload }),
        ).toEqual({ status: "failed" });
      }
    });
  });

  describe("getAttachmentDownload", () => {
    it("returns null when the object is missing", async () => {
      const bucket = createInMemoryR2Bucket();
      expect(
        await getAttachmentDownload(bucket, {
          objectKey: "obj_missing",
          filename: "note.txt",
          contentType: "text/plain",
        }),
      ).toBeNull();
    });

    it("serves safe raster images inline with nosniff, private no-store, and sandbox CSP", async () => {
      const bucket = createInMemoryR2Bucket();
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      bucket.objects.set("obj_img", bytes);

      const download = await getAttachmentDownload(bucket, {
        objectKey: "obj_img",
        filename: "Photo (1).png",
        contentType: "image/png",
      });

      expect(download).not.toBeNull();
      expect(await readStreamBytes(download!.body)).toEqual(bytes);
      expect(download!.headers.get("content-type")).toBe("image/png");
      expect(download!.headers.get("content-length")).toBe("4");
      expect(download!.headers.get("content-disposition")).toBe(
        `inline; filename="Photo (1).png"; filename*=UTF-8''Photo%20%281%29.png`,
      );
      expect(download!.headers.get("cache-control")).toBe("private, no-store");
      expect(download!.headers.get("x-content-type-options")).toBe("nosniff");
      expect(download!.headers.get("x-frame-options")).toBe("DENY");
      expect(download!.headers.get("referrer-policy")).toBe("no-referrer");
      expect(download!.headers.get("permissions-policy")).toBe(
        "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
      );
      expect(download!.headers.get("content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
    });

    it("forces attachment disposition for SVG, HTML, and non-raster files", async () => {
      const bucket = createInMemoryR2Bucket();
      const svg = new TextEncoder().encode("<svg><script>alert(1)</script></svg>");
      bucket.objects.set("obj_svg", svg);

      const download = await getAttachmentDownload(bucket, {
        objectKey: "obj_svg",
        filename: "diagram.svg",
        contentType: "image/svg+xml",
      });

      expect(download).not.toBeNull();
      expect(await readStreamBytes(download!.body)).toEqual(svg);
      expect(download!.headers.get("content-disposition")).toMatch(/^attachment; /);
      expect(download!.headers.get("cache-control")).toBe("private, no-store");
      expect(download!.headers.get("x-content-type-options")).toBe("nosniff");
      expect(download!.headers.get("x-frame-options")).toBe("DENY");
      expect(download!.headers.get("referrer-policy")).toBe("no-referrer");
      expect(download!.headers.get("permissions-policy")).toBe(
        "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
      );
      expect(download!.headers.get("content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
    });
  });

  describe("getAvatarDownload", () => {
    it("returns null when the Avatar object is missing", async () => {
      const bucket = createInMemoryR2Bucket();
      expect(
        await getAvatarDownload(bucket, {
          objectKey: "avtobj_missing",
          contentType: "image/png",
        }),
      ).toBeNull();
    });

    it("serves Avatar bytes inline with private immutable caching, nosniff, and sandbox CSP", async () => {
      const bucket = createInMemoryR2Bucket();
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      bucket.objects.set("avtobj_live", bytes);

      const download = await getAvatarDownload(bucket, {
        objectKey: "avtobj_live",
        contentType: "image/jpeg",
      });

      expect(download).not.toBeNull();
      expect(await readStreamBytes(download!.body)).toEqual(bytes);
      expect(download!.headers.get("content-type")).toBe("image/jpeg");
      expect(download!.headers.get("content-length")).toBe("6");
      expect(download!.headers.get("content-disposition")).toBe("inline");
      expect(download!.headers.get("cache-control")).toBe(
        "private, max-age=31536000, immutable",
      );
      expect(download!.headers.get("x-content-type-options")).toBe("nosniff");
      expect(download!.headers.get("x-frame-options")).toBe("DENY");
      expect(download!.headers.get("referrer-policy")).toBe("no-referrer");
      expect(download!.headers.get("permissions-policy")).toBe(
        "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
      );
      expect(download!.headers.get("content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
    });
  });

  describe("deleteAttachmentObject and deleteQueuedObjectKeys", () => {
    it("deletes one object directly and retries partial queued-cleanup failures deterministically", async () => {
      const bucket = createInMemoryR2Bucket({ failDeleteOnce: new Set(["avtobj_b"]) });
      bucket.objects.set("obj_single", new Uint8Array([1]));
      bucket.objects.set("obj_a", new Uint8Array([2]));
      bucket.objects.set("avtobj_b", new Uint8Array([3]));
      bucket.objects.set("avtobj_c", new Uint8Array([4]));

      await deleteAttachmentObject(bucket, "obj_single");
      expect(bucket.objects.has("obj_single")).toBe(false);

      const first = await deleteQueuedObjectKeys(bucket, ["obj_a", "avtobj_b", "avtobj_c"]);
      expect(first).toEqual({
        deletedKeys: ["obj_a", "avtobj_c"],
        failedKeys: ["avtobj_b"],
      });
      expect(bucket.objects.has("obj_a")).toBe(false);
      expect(bucket.objects.has("avtobj_b")).toBe(true);
      expect(bucket.objects.has("avtobj_c")).toBe(false);

      const second = await deleteQueuedObjectKeys(bucket, first.failedKeys);
      expect(second).toEqual({ deletedKeys: ["avtobj_b"], failedKeys: [] });
      expect(bucket.objects.size).toBe(0);
    });
  });

  describe("probeAttachmentStorage", () => {
    it("performs a non-mutating head check on the _health/probe sentinel key", async () => {
      const bucket = createInMemoryR2Bucket();
      const result = await probeAttachmentStorage(bucket);

      expect(result).toEqual({ ok: true });
      expect(bucket.operations).toEqual([{ op: "head", key: "_health/probe" }]);
      expect(bucket.objects.size).toBe(0);
    });

    it("reports unhealthy with the underlying error when R2 head rejects", async () => {
      const failure = new Error("R2 storage offline");
      const bucket = createInMemoryR2Bucket({ failHead: failure });

      const result = await probeAttachmentStorage(bucket);
      expect(result).toEqual({ ok: false, error: failure });
    });
  });
});
