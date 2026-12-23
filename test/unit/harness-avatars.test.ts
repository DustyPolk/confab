import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import type { AuthSessionResponse } from "../../src/shared/api";
import { detectAvatarImageContentType } from "../../src/shared/avatar";
import {
  avatarPath,
  downloadAvatar,
  minimalJpegBytes,
  minimalPngBytes,
  minimalWebpBytes,
  putAvatar,
  removeAvatar,
  requestRemoveAvatar,
  uploadAvatar,
} from "../harness/avatars";
import { HttpClient } from "../harness/http";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startTestServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: Buffer) => void,
): Promise<string> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      handler(request, response, Buffer.concat(chunks));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return `http://127.0.0.1:${port}`;
}

function sessionPayload(imageUrl: string | null): AuthSessionResponse {
  return {
    user: {
      id: "usr_ada",
      email: "ada@example.test",
      handle: "ada",
      displayName: "Ada Lovelace",
      avatar: { initials: "AL", color: "#4f46e5", imageUrl },
      createdAt: "2026-12-17T09:00:00.000Z",
    },
    membership: {
      role: "admin",
      status: "active",
      createdAt: "2026-12-17T09:00:00.000Z",
    },
    workspace: {
      id: "wks_01",
      name: "Confab",
      createdAt: "2026-12-17T09:00:00.000Z",
    },
    generalChannel: {
      id: "chn_general",
      slug: "general",
      visibility: "public",
      isGeneral: true,
      joined: true,
      topic: null,
      archivedAt: null,
      previousSlugs: [],
    },
    capabilities: {
      manageWorkspace: true,
      manageInvites: true,
      manageMembers: true,
      moderatePublicChannels: true,
      createChannels: true,
      joinPublicChannels: true,
      startDirectMessages: true,
      manageOwnProfile: true,
    },
    emailEnabled: false,
  };
}

describe("harness Avatar fixtures and HTTP helpers", () => {
  it("builds deterministic, isolated PNG, JPEG, and WebP raster fixtures", () => {
    const png = minimalPngBytes();
    const jpeg = minimalJpegBytes();
    const webp = minimalWebpBytes();

    expect(detectAvatarImageContentType(png)).toBe("image/png");
    expect(detectAvatarImageContentType(jpeg)).toBe("image/jpeg");
    expect(detectAvatarImageContentType(webp)).toBe("image/webp");

    // Mutating returned bytes does not corrupt future fixture calls.
    const originalFirstByte = png[0];
    png[0] = 0x00;
    expect(minimalPngBytes()[0]).toBe(originalFirstByte);
    expect(minimalJpegBytes()).toEqual(jpeg);
    expect(minimalWebpBytes()).toEqual(webp);
  });

  it("formats canonical Avatar download paths", () => {
    expect(avatarPath("avt_123")).toBe("/api/avatars/avt_123");
    expect(avatarPath("avt/weird")).toBe("/api/avatars/avt%2Fweird");
  });

  it("uploads, downloads (by path or ID), and removes Avatars with strict contract validation", async () => {
    const seen: Array<{ method: string; url: string; contentType: string | undefined; bytes: Uint8Array }> = [];
    const baseUrl = await startTestServer((request, response, body) => {
      seen.push({
        method: request.method ?? "",
        url: request.url ?? "",
        contentType: request.headers["content-type"],
        bytes: Uint8Array.from(body),
      });
      if (request.method === "PUT" && request.url === "/api/auth/me/avatar") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(sessionPayload("/api/avatars/avt_01")));
        return;
      }
      if (request.method === "GET" && request.url === "/api/avatars/avt_01") {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(Buffer.from(minimalPngBytes()));
        return;
      }
      if (request.method === "DELETE" && request.url === "/api/auth/me/avatar") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(sessionPayload(null)));
        return;
      }
      response.writeHead(404);
      response.end();
    });

    const client = new HttpClient(baseUrl);
    const png = minimalPngBytes();

    const uploaded = await uploadAvatar(client, { bytes: png, contentType: "image/png" });
    expect(uploaded.imageUrl).toBe("/api/avatars/avt_01");
    expect(uploaded.avatar.imageUrl).toBe("/api/avatars/avt_01");
    expect(seen[0]).toEqual({
      method: "PUT",
      url: "/api/auth/me/avatar",
      contentType: "image/png",
      bytes: png,
    });

    const byPath = await downloadAvatar(client, uploaded.imageUrl);
    expect(byPath.status).toBe(200);
    expect(byPath.body).toEqual(png);

    const byId = await downloadAvatar(client, "avt_01");
    expect(byId.status).toBe(200);
    expect(byId.body).toEqual(png);

    const rawPut = await putAvatar(client, { bytes: minimalWebpBytes(), contentType: "image/webp" });
    expect(rawPut.status).toBe(200);

    const removed = await removeAvatar(client);
    expect(removed.avatar.imageUrl).toBeNull();

    const rawDelete = await requestRemoveAvatar(client);
    expect(rawDelete.status).toBe(200);
  });

  it("rejects uploadAvatar responses that return null or malformed imageUrl", async () => {
    const baseUrl = await startTestServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(sessionPayload(null)));
    });
    const client = new HttpClient(baseUrl);

    await expect(
      uploadAvatar(client, { bytes: minimalPngBytes(), contentType: "image/png" }),
    ).rejects.toThrow(/imageUrl/i);
  });
});
