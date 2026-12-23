import { createECDH } from "node:crypto";

import { describe, expect, it } from "vitest";

import { validatePushSubscriptionInput, type PushSubscriptionInput } from "../../src/shared/push";
import {
  createPushStore,
  type BrowserPushSubscription,
  type PushSupport,
} from "../../src/web/push-store";
import {
  buildVapidAuthorization,
  encryptPushMessage,
  fromBase64Url,
  generateVapidKeys,
  toBase64Url,
} from "../../src/worker/push/crypto";
import { isAllowedPushEndpoint } from "../../src/worker/push/endpoint";
import { decryptPushMessage, verifyVapid } from "../harness/push-service";

// RFC 8291, section 5 and appendix A.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  senderPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  senderPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  receiverPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  message:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

describe("push cryptography", () => {
  it("reproduces the RFC 8291 example message", async () => {
    const body = await encryptPushMessage(
      RFC.plaintext,
      { p256dh: RFC.receiverPublic, auth: RFC.auth },
      {
        salt: fromBase64Url(RFC.salt),
        senderKeys: { publicKey: RFC.senderPublic, privateKey: RFC.senderPrivate },
      },
    );
    expect(toBase64Url(body)).toBe(RFC.message);
  });

  it("encrypts with fresh keys for a device that can read it", async () => {
    const device = createECDH("prime256v1");
    device.generateKeys();
    const auth = Buffer.alloc(16, 7);
    const keys = { p256dh: device.getPublicKey("base64url"), auth: auth.toString("base64url") };
    const first = await encryptPushMessage("héllo", keys);
    const second = await encryptPushMessage("héllo", keys);
    expect(decryptPushMessage(Buffer.from(first), device, auth)).toBe("héllo");
    expect(toBase64Url(first)).not.toBe(toBase64Url(second));
  });

  it("signs a VAPID token for one push service", async () => {
    const keys = await generateVapidKeys();
    const nowMs = Date.UTC(2026, 11, 21);
    const { claims, publicKey } = verifyVapid(
      await buildVapidAuthorization({
        keys,
        audience: "https://web.push.apple.com",
        subject: "https://chat.example.com",
        nowMs,
      }),
    );
    expect(publicKey).toBe(keys.publicKey);
    expect(claims).toEqual({
      aud: "https://web.push.apple.com",
      exp: nowMs / 1000 + 12 * 60 * 60,
      sub: "https://chat.example.com",
    });
  });
});

describe("push endpoints", () => {
  it.each([
    ["https://fcm.googleapis.com/fcm/send/abc", true],
    ["https://web.push.apple.com/abc", true],
    ["https://updates.push.services.mozilla.com/wpush/v2/abc", true],
    ["https://wns2-by3p.notify.windows.com/w/?token=abc", true],
    ["http://fcm.googleapis.com/fcm/send/abc", false],
    ["https://fcm.googleapis.com:8443/abc", false],
    ["https://user@fcm.googleapis.com/abc", false],
    ["https://evil-fcm.googleapis.com/abc", false],
    ["https://push.apple.com.example.test/abc", false],
    ["https://169.254.169.254/latest", false],
    ["not a url", false],
  ])("%s -> %s", (endpoint, allowed) => {
    expect(isAllowedPushEndpoint(endpoint, {})).toBe(allowed);
  });

  it("adds exact operator hosts", () => {
    const env = { PUSH_EXTRA_HOSTS: "push.example.com, localhost:9443" };
    expect(isAllowedPushEndpoint("https://push.example.com/x", env)).toBe(true);
    expect(isAllowedPushEndpoint("https://localhost:9443/x", env)).toBe(true);
    expect(isAllowedPushEndpoint("https://a.push.example.com/x", env)).toBe(false);
  });

  it("validates the subscription's shape", () => {
    const keys = { p256dh: `${RFC.receiverPublic}=`, auth: `${RFC.auth}==` };
    expect(validatePushSubscriptionInput({ endpoint: "https://a.test/x", keys })).toEqual({
      ok: true,
      values: { endpoint: "https://a.test/x", keys: { p256dh: RFC.receiverPublic, auth: RFC.auth } },
    });
    expect(validatePushSubscriptionInput({ endpoint: "http://a.test", keys: { p256dh: "x" } })).toMatchObject({
      ok: false,
      fields: { endpoint: expect.any(String), keys: expect.any(String) },
    });
    expect(validatePushSubscriptionInput({}).ok).toBe(false);
  });
});

function setup(options: {
  support?: PushSupport;
  enabled?: boolean;
  owner?: string | null;
  subscribedWith?: string;
  permission?: "granted" | "denied" | "default";
  answer?: "granted" | "denied" | "default";
} = {}) {
  const calls: string[] = [];
  const saved: PushSubscriptionInput[] = [];
  let owner = options.owner ?? null;
  let permission = options.permission ?? "granted";
  let current: BrowserPushSubscription | null = null;
  const make = (publicKey: string): BrowserPushSubscription => ({
    input: { endpoint: `https://push.test/${publicKey}`, keys: { p256dh: "p", auth: "a" } },
    publicKey,
    unsubscribe: async () => {
      calls.push("unsubscribe");
      current = null;
    },
  });
  if (options.subscribedWith !== undefined) {
    current = make(options.subscribedWith);
  }
  const store = createPushStore({
    userId: "me",
    browser: {
      support: () => options.support ?? "ok",
      permission: () => permission,
      requestPermission: async () => (permission = options.answer ?? "granted"),
      currentSubscription: async () => current,
      subscribe: async (key) => {
        calls.push("subscribe");
        return (current = make(key));
      },
      readOwner: () => owner,
      writeOwner: (next) => {
        owner = next;
      },
    },
    api: {
      fetchConfig: async () => {
        calls.push("config");
        const enabled = options.enabled ?? true;
        return { enabled, publicKey: enabled ? "key" : null };
      },
      save: async (input) => {
        saved.push(input);
        return { subscribed: true };
      },
      remove: async () => {
        calls.push("remove");
        return { subscribed: false };
      },
      sendTest: async () => ({ status: "sent", alertsOff: false }),
    },
  });
  return { store, calls, saved, owner: () => owner };
}

describe("push store", () => {
  it("turns on and off", async () => {
    const { store, calls, saved, owner } = setup({ permission: "default" });
    await store.sync();
    expect(store.getSnapshot().status).toBe("off");
    await store.enable();
    expect(store.getSnapshot().status).toBe("on");
    expect(saved).toHaveLength(1);
    expect(owner()).toBe("me");
    await store.disable();
    expect(store.getSnapshot().status).toBe("off");
    expect(calls.slice(-2)).toEqual(["remove", "unsubscribe"]);
    expect(owner()).toBeNull();
  });

  it("explains why it is unavailable", async () => {
    const status = async (options: Parameters<typeof setup>[0]): Promise<string> => {
      const { store } = setup(options);
      await store.sync();
      return store.getSnapshot().status;
    };
    expect(await status({ enabled: false })).toBe("server_off");
    expect(await status({ support: "needs_install" })).toBe("needs_install");
    expect(await status({ permission: "denied" })).toBe("blocked");
  });

  it("stays off when permission is refused", async () => {
    const { store, saved } = setup({ permission: "default", answer: "denied" });
    await store.sync();
    await store.enable();
    expect(store.getSnapshot().status).toBe("blocked");
    expect(saved).toHaveLength(0);
  });

  it("hands an existing subscription to the new session after signing in again", async () => {
    const { store, calls, saved } = setup({ owner: "me", subscribedWith: "key" });
    await store.resume();
    expect(store.getSnapshot().status).toBe("on");
    expect(saved).toHaveLength(1);
    expect(calls).toEqual(["config"]);
  });

  it("drops a subscription another Member made in this browser", async () => {
    const { store, calls, saved, owner } = setup({ owner: "someone-else", subscribedWith: "key" });
    await store.resume();
    expect(store.getSnapshot().status).toBe("off");
    expect(calls).toContain("unsubscribe");
    expect(saved).toHaveLength(0);
    expect(owner()).toBeNull();
  });

  it("subscribes again when the server's key changed", async () => {
    const { store, calls, saved } = setup({ owner: "me", subscribedWith: "old-key" });
    await store.resume();
    expect(calls).toEqual(["config", "unsubscribe", "subscribe"]);
    expect(saved[0]?.endpoint).toBe("https://push.test/key");
  });

  it("makes no request where push was never turned on", async () => {
    const { store, calls } = setup();
    await store.resume();
    expect(calls).toEqual([]);
  });
});
