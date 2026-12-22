import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
  type ECDH,
} from "node:crypto";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";

import type { PushPayload, PushSubscriptionInput } from "../../src/shared/push";
import { createTestPki } from "./test-pki";

/** One browser's end of a push subscription: its keys, and what it has received. */
export interface FakePushDevice {
  readonly subscription: PushSubscriptionInput;
  readonly received: PushPayload[];
  /** What the push service answers for this device (default 201). */
  answer: number;
}

export interface FakePushService {
  /** App options that let workerd reach this service and accept its endpoints. */
  readonly app: { env: Record<string, string>; mail: { trustedCaPem: string } };
  createDevice(): FakePushDevice;
  stop(): Promise<void>;
}

const b64 = (value: Buffer): string => value.toString("base64url");

/** Decrypts one RFC 8291 `aes128gcm` message the way a browser does. */
export function decryptPushMessage(body: Buffer, receiver: ECDH, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const keyLength = body.readUInt8(20);
  const senderPublic = body.subarray(21, 21 + keyLength);
  const ciphertext = body.subarray(21 + keyLength);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), receiver.getPublicKey(), senderPublic]);
  const inputKey = Buffer.from(hkdfSync("sha256", receiver.computeSecret(senderPublic), auth, info, 32));
  const key = Buffer.from(hkdfSync("sha256", inputKey, salt, "Content-Encoding: aes128gcm\0", 16));
  const nonce = Buffer.from(hkdfSync("sha256", inputKey, salt, "Content-Encoding: nonce\0", 12));
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const record = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  if (record.at(-1) !== 2) {
    throw new Error("The push record does not end with the last-record delimiter.");
  }
  return record.subarray(0, -1).toString("utf8");
}

/** Verifies a VAPID `Authorization` header and returns its claims and public key. */
export function verifyVapid(header: string): { claims: { aud: string; exp: number; sub: string }; publicKey: string } {
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
  if (match === null) {
    throw new Error(`Not a VAPID header: ${header}`);
  }
  const [, head, claims, signature, publicKey] = match as unknown as string[];
  const point = Buffer.from(publicKey!, "base64url");
  const key = createPublicKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) },
  });
  const valid = verify(
    "sha256",
    Buffer.from(`${head!}.${claims!}`),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature!, "base64url"),
  );
  if (!valid) {
    throw new Error("The VAPID signature does not verify.");
  }
  return {
    claims: JSON.parse(Buffer.from(claims!, "base64url").toString("utf8")) as { aud: string; exp: number; sub: string },
    publicKey: publicKey!,
  };
}

/**
 * An HTTPS stand-in for a browser vendor's push service. It rejects a request
 * that a real one would: a bad VAPID token, missing headers, or a message the
 * device cannot decrypt.
 */
export async function startFakePushService(): Promise<FakePushService> {
  const pki = await createTestPki();
  const devices = new Map<string, { device: FakePushDevice; ecdh: ECDH; auth: Buffer }>();
  const server = createServer({ key: pki.leafKey, cert: pki.leafCert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const entry = devices.get(request.url ?? "");
      if (entry === undefined) {
        response.writeHead(404).end();
        return;
      }
      try {
        const { claims } = verifyVapid(request.headers.authorization ?? "");
        const lifetime = claims.exp - Date.now() / 1000;
        if (claims.aud !== origin || lifetime <= 0 || lifetime > 86_400 || !claims.sub.startsWith("https://")) {
          throw new Error("bad VAPID claims");
        }
        if (request.headers["content-encoding"] !== "aes128gcm" || Number(request.headers.ttl) <= 0) {
          throw new Error("bad headers");
        }
        const text = decryptPushMessage(Buffer.concat(chunks), entry.ecdh, entry.auth);
        if (entry.device.answer === 201) {
          entry.device.received.push(JSON.parse(text) as PushPayload);
        }
        response.writeHead(entry.device.answer).end();
      } catch {
        response.writeHead(400).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  const host = `localhost:${String((server.address() as AddressInfo).port)}`;
  const origin = `https://${host}`;
  return {
    app: {
      env: { PUSH_NOTIFICATIONS: "true", PUSH_EXTRA_HOSTS: host },
      mail: { trustedCaPem: pki.caPem },
    },
    createDevice() {
      const path = `/push/${randomBytes(12).toString("hex")}`;
      const ecdh = createECDH("prime256v1");
      ecdh.generateKeys();
      const auth = randomBytes(16);
      const device: FakePushDevice = {
        subscription: {
          endpoint: `${origin}${path}`,
          keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) },
        },
        received: [],
        answer: 201,
      };
      devices.set(path, { device, ecdh, auth });
      return device;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await pki.remove();
    },
  };
}
