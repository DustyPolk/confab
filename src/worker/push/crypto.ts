/**
 * Web Push cryptography on WebCrypto: message encryption (RFC 8291 over the
 * RFC 8188 `aes128gcm` coding) and VAPID server identification (RFC 8292).
 *
 * The push service (Google, Mozilla, Apple, Microsoft) relays the message but
 * cannot read it: only the browser holds the key it is encrypted for.
 */

/** The server's P-256 signing key, as stored in the Workspace database. */
export interface VapidKeys {
  /** Uncompressed public point, base64url. Browsers subscribe with it. */
  readonly publicKey: string;
  /** Private scalar `d`, base64url. Never leaves the server. */
  readonly privateKey: string;
}

export interface PushKeys {
  readonly p256dh: string;
  readonly auth: string;
}

/** The WebCrypto shapes used here; the Worker and Node type sets do not both name them. */
interface KeyPair {
  readonly publicKey: CryptoKey;
  readonly privateKey: CryptoKey;
}
interface EcPrivateJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
  ext: true;
}

const P256_ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const P256_ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const RECORD_SIZE = 4096;
const encoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/** The JWK form of a P-256 key pair kept as a raw public point and private scalar. */
function privateJwk(keys: VapidKeys): EcPrivateJwk {
  const point = fromBase64Url(keys.publicKey);
  return {
    kty: "EC",
    crv: "P-256",
    x: toBase64Url(point.slice(1, 33)),
    y: toBase64Url(point.slice(33, 65)),
    d: keys.privateKey,
    ext: true,
  };
}

async function exportKeys(pair: KeyPair): Promise<VapidKeys> {
  const point = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as { d?: string };
  return { publicKey: toBase64Url(new Uint8Array(point)), privateKey: jwk.d! };
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  return exportKeys(
    (await crypto.subtle.generateKey(P256_ECDSA, true, ["sign", "verify"])) as KeyPair,
  );
}

async function hkdf(
  salt: Uint8Array<ArrayBuffer>,
  secret: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

/** Fixed values in place of the random ones, for the RFC 8291 test vector. */
export interface EncryptionInputs {
  readonly salt: Uint8Array<ArrayBuffer>;
  readonly senderKeys: VapidKeys;
}

/** Encrypts `plaintext` for one browser as a single `aes128gcm` record. */
export async function encryptPushMessage(
  plaintext: string,
  receiver: PushKeys,
  inputs?: EncryptionInputs,
): Promise<Uint8Array<ArrayBuffer>> {
  const salt = inputs?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const sender =
    inputs?.senderKeys ??
    (await exportKeys(
      (await crypto.subtle.generateKey(P256_ECDH, true, ["deriveBits"])) as KeyPair,
    ));
  const senderPublic = fromBase64Url(sender.publicKey);
  const receiverPublic = fromBase64Url(receiver.p256dh);

  const senderKey = await crypto.subtle.importKey("jwk", privateJwk(sender), P256_ECDH, false, [
    "deriveBits",
  ]);
  const receiverKey = await crypto.subtle.importKey("raw", receiverPublic, P256_ECDH, false, []);
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      // workers-types names this field `$public`; the runtime reads the standard `public`.
      { name: "ECDH", public: receiverKey } as unknown as Parameters<
        typeof crypto.subtle.deriveBits
      >[0],
      senderKey,
      256,
    ),
  );

  const inputKey = await hkdf(
    fromBase64Url(receiver.auth),
    sharedSecret,
    concat(encoder.encode("WebPush: info\0"), receiverPublic, senderPublic),
    32,
  );
  const contentKey = await hkdf(
    salt,
    inputKey,
    concat(encoder.encode("Content-Encoding: aes128gcm\0")),
    16,
  );
  const nonce = await hkdf(salt, inputKey, concat(encoder.encode("Content-Encoding: nonce\0")), 12);

  const aesKey = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  // 0x02 marks the last (here the only) record.
  const record = concat(encoder.encode(plaintext), new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, record),
  );

  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, RECORD_SIZE);
  return concat(salt, recordSize, new Uint8Array([senderPublic.length]), senderPublic, ciphertext);
}

/** Apple refuses a token that expires more than a day ahead. */
const VAPID_TOKEN_TTL_SECONDS = 12 * 60 * 60;

/** Builds the `Authorization` header that identifies this server to one push service. */
export async function buildVapidAuthorization(options: {
  readonly keys: VapidKeys;
  /** Origin of the push endpoint. */
  readonly audience: string;
  /** Contact for the push service: an https URL or `mailto:`. */
  readonly subject: string;
  readonly nowMs: number;
}): Promise<string> {
  const segment = (value: object): string => toBase64Url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${segment({ typ: "JWT", alg: "ES256" })}.${segment({
    aud: options.audience,
    exp: Math.floor(options.nowMs / 1000) + VAPID_TOKEN_TTL_SECONDS,
    sub: options.subject,
  })}`;
  const key = await crypto.subtle.importKey("jwk", privateJwk(options.keys), P256_ECDSA, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(unsigned),
  );
  return `vapid t=${unsigned}.${toBase64Url(new Uint8Array(signature))}, k=${options.keys.publicKey}`;
}
