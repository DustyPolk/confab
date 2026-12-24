import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32, deflateSync } from "node:zlib";

export interface FakePage {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /** Answers only after this. */
  readonly after?: Promise<unknown>;
}

/** A website that Messages link to. Any path that has no page answers 404. */
export interface FakeSite {
  /** `localhost:<port>`, for `LINK_PREVIEW_EXTRA_HOSTS`. */
  readonly host: string;
  readonly origin: string;
  readonly pages: Map<string, FakePage>;
  /** Every request so far, in order. */
  readonly requests: Array<{ readonly path: string; readonly headers: IncomingHttpHeaders }>;
  stop(): Promise<void>;
}

export const htmlPage = (head: string): FakePage => ({
  headers: { "content-type": "text/html; charset=utf-8" },
  body: `<!doctype html><html><head>${head}</head><body>Page</body></html>`,
});

/** A picture in one color that a browser can show, `width` by `height` pixels. */
export function solidPng(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const row = Buffer.alloc(1 + width, 0x90);
  row[0] = 0;
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export async function startFakeSite(): Promise<FakeSite> {
  const pages: FakeSite["pages"] = new Map();
  const requests: FakeSite["requests"] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push({ path, headers: request.headers });
    const page = pages.get(path) ?? { status: 404 };
    void Promise.resolve(page.after).then(() => {
      response.writeHead(page.status ?? 200, page.headers).end(page.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  const host = `localhost:${String((server.address() as AddressInfo).port)}`;
  return {
    host,
    origin: `http://${host}`,
    pages,
    requests,
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
