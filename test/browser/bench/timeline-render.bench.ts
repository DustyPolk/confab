import { appendFile } from "node:fs/promises";

import { expect, test, type CDPSession, type Page } from "@playwright/test";

import {
  addReaction,
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  sendMessage,
  sendReply,
  uniquePassword,
  type AppWebSocket,
} from "../../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../support";

// Measures render work in the real production build of the SPA, served by the
// real Worker, with a seeded 300-message Channel loaded in the timeline.
//
// A React DevTools global hook (installed before React loads) walks each
// committed fiber tree and counts components that actually rendered
// (PerformedWork flag, the same test React DevTools uses). MessageItem rows are
// identified by their props shape, so the count survives minification.
//
// Per sample it reports:
//   messageItems  MessageItem renders caused by the input
//   components    all function-component renders caused by the input
//   commitMs      input event -> last React commit
//   paintMs       input event -> first task after the next animation frame
//                 (an input-to-next-paint proxy; includes style and layout)
//   scriptMs      main-thread JS time over the sample window (CDP
//                 Performance.getMetrics ScriptDuration delta)
//   taskMs        all main-thread task time over the window (TaskDuration
//                 delta: JS plus style, layout, and paint work)
//
// Env: BENCH_KEYSTROKES (default 40), BENCH_EVENTS (default 6),
//      BENCH_OUT (append one JSON line per run), BENCH_LABEL (run label),
//      BENCH_TRACE (write a Chromium trace of the typing scenario to this path;
//      tracing slows the page, so do not report numbers from a traced run).

const MESSAGE_COUNT = 300;
const PAGE_SIZE = 50;
const KEYSTROKES = Number(process.env.BENCH_KEYSTROKES ?? 40);
const EVENTS = Number(process.env.BENCH_EVENTS ?? 6);
const WARMUP_KEYSTROKES = 5;
const QUIET_MS = 250;

interface PageSample {
  inputKind: string | null;
  messageItems: number;
  components: number;
  commits: number;
  commitMs: number | null;
  paintMs: number | null;
  wsTypes: string[];
}

interface BenchSample extends PageSample {
  scriptMs: number;
  taskMs: number;
}

interface BenchApi {
  reset(): void;
  settle(quietMs: number): Promise<void>;
  sample(): PageSample;
}

declare global {
  interface Window {
    __bench: BenchApi;
  }
}

function installBenchHook(): void {
  interface Fiber {
    tag: number;
    flags: number;
    child: Fiber | null;
    sibling: Fiber | null;
    alternate: Fiber | null;
    memoizedProps: unknown;
  }
  interface FiberRoot {
    current: Fiber;
  }
  // FunctionComponent, ForwardRef, SimpleMemoComponent.
  const componentTags = new Set([0, 11, 15]);
  const performedWork = 1;

  let commits: Array<{ t: number; messageItems: number; components: number }> = [];
  let inputAt: number | null = null;
  let inputKind: string | null = null;
  let paintAt: number | null = null;
  let lastActivity = performance.now();
  let wsTypes: string[] = [];

  function isMessageItemProps(props: unknown): boolean {
    return (
      typeof props === "object" && props !== null && "entry" in props && "currentUserId" in props
    );
  }

  function countRendered(root: FiberRoot): { messageItems: number; components: number } {
    let messageItems = 0;
    let components = 0;
    const stack: Fiber[] = [root.current];
    while (stack.length > 0) {
      const fiber = stack.pop() as Fiber;
      const rendered = fiber.alternate === null || (fiber.flags & performedWork) !== 0;
      if (componentTags.has(fiber.tag) && rendered) {
        components += 1;
        if (isMessageItemProps(fiber.memoizedProps)) {
          messageItems += 1;
        }
      }
      if (fiber.sibling !== null) {
        stack.push(fiber.sibling);
      }
      // A bailed-out subtree keeps the previous tree's child pointer; skip it.
      if (fiber.child !== null && (fiber.alternate === null || fiber.child !== fiber.alternate.child)) {
        stack.push(fiber.child);
      }
    }
    return { messageItems, components };
  }

  function markInput(kind: string): void {
    lastActivity = performance.now();
    if (inputAt !== null) {
      return;
    }
    inputAt = lastActivity;
    inputKind = kind;
    requestAnimationFrame(() => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        paintAt = performance.now();
      };
      channel.port2.postMessage(0);
    });
  }

  const renderers = new Map<number, unknown>();
  (window as unknown as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    isDisabled: false,
    renderers,
    inject(renderer: unknown): number {
      const id = renderers.size + 1;
      renderers.set(id, renderer);
      return id;
    },
    onCommitFiberRoot(_id: number, root: FiberRoot): void {
      if (inputAt === null) {
        return;
      }
      const counts = countRendered(root);
      const t = performance.now();
      lastActivity = t;
      commits.push({ t, ...counts });
    },
    onCommitFiberUnmount(): void {},
    onPostCommitFiberRoot(): void {},
    onScheduleFiberRoot(): void {},
    checkDCE(): void {},
  };

  document.addEventListener("keydown", () => markInput("key"), true);

  const NativeWebSocket = window.WebSocket;
  class BenchWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      // Registered before the app's onmessage handler, so it runs first.
      this.addEventListener("message", (event: MessageEvent) => {
        if (inputAt === null || inputKind === "ws") {
          try {
            wsTypes.push(String((JSON.parse(String(event.data)) as { type?: unknown }).type));
          } catch {
            wsTypes.push("unparsed");
          }
        }
        markInput("ws");
      });
    }
  }
  window.WebSocket = BenchWebSocket;

  window.__bench = {
    reset() {
      commits = [];
      inputAt = null;
      inputKind = null;
      paintAt = null;
      wsTypes = [];
      lastActivity = performance.now();
    },
    settle(quietMs: number) {
      const startedAt = performance.now();
      return new Promise<void>((resolve, reject) => {
        const poll = (): void => {
          const now = performance.now();
          if (inputAt !== null && paintAt !== null && now - lastActivity >= quietMs) {
            resolve();
            return;
          }
          if (now - startedAt > 15_000) {
            reject(new Error(`bench settle timed out (input=${String(inputKind)})`));
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
    },
    sample() {
      const last = commits[commits.length - 1];
      return {
        inputKind,
        messageItems: commits.reduce((sum, c) => sum + c.messageItems, 0),
        components: commits.reduce((sum, c) => sum + c.components, 0),
        commits: commits.length,
        commitMs: inputAt !== null && last !== undefined ? last.t - inputAt : null,
        paintMs: inputAt !== null && paintAt !== null ? paintAt - inputAt : null,
        wsTypes: [...wsTypes],
      };
    },
  };
}

async function mainThreadSeconds(cdp: CDPSession): Promise<{ script: number; task: number }> {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const value = (name: string): number => metrics.find((m) => m.name === name)?.value ?? 0;
  return { script: value("ScriptDuration"), task: value("TaskDuration") };
}

async function measure(
  page: Page,
  cdp: CDPSession,
  action: () => Promise<void>,
): Promise<BenchSample> {
  await page.evaluate(() => window.__bench.reset());
  const before = await mainThreadSeconds(cdp);
  await action();
  await page.evaluate((quiet) => window.__bench.settle(quiet), QUIET_MS);
  const after = await mainThreadSeconds(cdp);
  const sample = await page.evaluate(() => window.__bench.sample());
  return {
    ...sample,
    scriptMs: (after.script - before.script) * 1000,
    taskMs: (after.task - before.task) * 1000,
  };
}

const BODIES = [
  "Morning! Pushing the **release notes** draft now.",
  "Can someone review `src/web/MessageItem.tsx` before lunch?",
  "Docs are here: https://example.com/docs/getting-started",
  "> quoted context from yesterday\n\nAgreed, let's ship it.",
  "- item one\n- item two\n- item three",
  "```\nconst total = items.reduce((sum, item) => sum + item.price, 0);\nconsole.log(total);\n```",
  "@bench-bob can you take a look when you have a minute?",
  "_italic_ and ~~strike~~ and **bold** in one line",
  "Short one.",
  "The migration finished overnight. Row counts match, the dashboards look sane, and the only alert was the expected disk warning on the replica. I will close the ticket after standup.",
];

function at<T>(values: readonly T[], index: number): T {
  const value = values[index];
  if (value === undefined) {
    throw new Error(`index ${index} out of range (length ${values.length})`);
  }
  return value;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (at(sorted, mid - 1) + at(sorted, mid)) / 2 : at(sorted, mid);
}

interface ScenarioSummary {
  samples: number;
  messageItemsMedian: number;
  messageItemsMax: number;
  componentsMedian: number;
  commitMsMedian: number | null;
  paintMsMedian: number | null;
  scriptMsMedian: number;
  taskMsMedian: number;
  wsTypes: string[];
}

function summarize(samples: BenchSample[]): ScenarioSummary {
  const commitMs = samples.flatMap((s) => (s.commitMs === null ? [] : [s.commitMs]));
  const paintMs = samples.flatMap((s) => (s.paintMs === null ? [] : [s.paintMs]));
  return {
    samples: samples.length,
    messageItemsMedian: median(samples.map((s) => s.messageItems)),
    messageItemsMax: Math.max(...samples.map((s) => s.messageItems)),
    componentsMedian: median(samples.map((s) => s.components)),
    commitMsMedian: commitMs.length > 0 ? median(commitMs) : null,
    paintMsMedian: paintMs.length > 0 ? median(paintMs) : null,
    scriptMsMedian: median(samples.map((s) => s.scriptMs)),
    taskMsMedian: median(samples.map((s) => s.taskMs)),
    wsTypes: [...new Set(samples.flatMap((s) => s.wsTypes))].sort(),
  };
}

test("timeline render work with 300 loaded messages", async ({ page }) => {
  await withApp(
    async (app) => {
      const adminPassword = uniquePassword("bench-admin");
      const setup = await completeFirstRunSetup(app, {
        workspaceName: "Bench Workspace",
        email: "bench-admin@example.test",
        handle: "bench-admin",
        displayName: "Bench Admin",
        password: adminPassword,
      });
      expect(setup.response.status).toBe(201);
      const admin = setup.client;
      const bob = await joinViaInvite(app, admin, {
        email: "bench-bob@example.test",
        handle: "bench-bob",
        displayName: "Bench Bob",
      });
      const carol = await joinViaInvite(app, admin, {
        email: "bench-carol@example.test",
        handle: "bench-carol",
        displayName: "Bench Carol",
      });
      const room = await createChannel(admin, { slug: "bench-room", visibility: "public" });
      const other = await createChannel(admin, { slug: "bench-other", visibility: "public" });
      for (const member of [bob, carol]) {
        expect((await member.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
        expect((await member.client.post(`/api/channels/${other.channel.id}/join`)).status).toBe(200);
      }

      // Deterministic author runs (1-4 in a row) so rows mix full and compact layouts.
      const authors = [admin, bob.client, carol.client];
      let seed = 7;
      const nextRandom = (): number => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
      };
      const messageIds: string[] = [];
      let authorIndex = 0;
      let runLeft = 0;
      for (let i = 0; i < MESSAGE_COUNT; i += 1) {
        if (runLeft === 0) {
          authorIndex = Math.floor(nextRandom() * authors.length);
          runLeft = 1 + Math.floor(nextRandom() * 4);
        }
        runLeft -= 1;
        const { message } = await sendMessage(at(authors, authorIndex), room.channel.id, {
          body: `${at(BODIES, i % BODIES.length)} (#${i + 1})`,
        });
        messageIds.push(message.id);
        if (i % 10 === 3) {
          await addReaction(bob.client, message.id, "👍");
        }
        if (i % 37 === 5) {
          await sendReply(carol.client, room.channel.id, message.id, { body: "Thread reply one" });
          await sendReply(bob.client, room.channel.id, message.id, { body: "Thread reply two" });
        }
      }

      await signInThroughUi(page, app, "bench-admin@example.test", adminPassword);
      await page.addInitScript(installBenchHook);
      await page.goto(`${app.baseUrl}/channels/bench-room`);
      await waitForRealtimeConnected(page);
      const region = page.getByRole("region", { name: "#bench-room Messages" });
      const rows = region.locator("li.message-item");
      await expect(rows).toHaveCount(PAGE_SIZE);
      for (let loaded = PAGE_SIZE; loaded < MESSAGE_COUNT; loaded += PAGE_SIZE) {
        await region.getByRole("button", { name: "Load older messages" }).click();
        await expect(rows).toHaveCount(Math.min(loaded + PAGE_SIZE, MESSAGE_COUNT));
      }
      expect(await page.evaluate(() => typeof window.__bench)).toBe("object");
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Performance.enable");

      const composer = page.getByLabel("Message text");
      await composer.click();
      const text = "hello team this is a quick benchmark draft message ";
      const typing: BenchSample[] = [];
      const browser = page.context().browser();
      const tracePath = process.env.BENCH_TRACE;
      if (tracePath !== undefined && browser !== null) {
        await browser.startTracing(page, { path: tracePath, screenshots: false });
      }
      for (let i = 0; i < WARMUP_KEYSTROKES + KEYSTROKES; i += 1) {
        const sample = await measure(page, cdp, () => page.keyboard.press(at([...text], i % text.length)));
        if (i >= WARMUP_KEYSTROKES) {
          typing.push(sample);
        }
      }
      if (tracePath !== undefined && browser !== null) {
        await browser.stopTracing();
      }
      // The keystrokes reached the real composer.
      await expect(composer).toHaveValue(
        Array.from({ length: WARMUP_KEYSTROKES + KEYSTROKES }, (_, i) => at([...text], i % text.length)).join(""),
      );
      await composer.fill("");

      const ownSend: BenchSample[] = [];
      for (let i = 0; i < EVENTS; i += 1) {
        await composer.fill(`Own message ${i}`);
        ownSend.push(await measure(page, cdp, () => page.keyboard.press("Enter")));
      }
      await expect(composer).toHaveValue("");

      const incoming: BenchSample[] = [];
      for (let i = 0; i < EVENTS; i += 1) {
        incoming.push(
          await measure(page, cdp, async () => {
            await sendMessage(bob.client, room.channel.id, { body: `Live message ${i}` });
          }),
        );
      }
      await expect(rows).toHaveCount(MESSAGE_COUNT + 2 * EVENTS);
      await expect(region.locator('li.message-item[data-message-state="sent"]')).toHaveCount(
        MESSAGE_COUNT + 2 * EVENTS,
      );

      const emojis = ["🎉", "🚀", "👀", "✅", "🔥", "💯", "🙏", "😄"];
      const reactions: BenchSample[] = [];
      for (let i = 0; i < EVENTS; i += 1) {
        reactions.push(
          await measure(page, cdp, async () => {
            await addReaction(bob.client, at(messageIds, 150), at(emojis, i % emojis.length));
          }),
        );
      }

      const otherChannel: BenchSample[] = [];
      for (let i = 0; i < EVENTS; i += 1) {
        otherChannel.push(
          await measure(page, cdp, async () => {
            await sendMessage(bob.client, other.channel.id, { body: `Elsewhere ${i}` });
          }),
        );
      }

      const presence: BenchSample[] = [];
      let bobSocket: AppWebSocket | null = null;
      for (let i = 0; i < EVENTS; i += 1) {
        presence.push(
          await measure(page, cdp, async () => {
            if (bobSocket === null) {
              bobSocket = await connectRealtime(app, bob.client);
            } else {
              await bobSocket.close();
              bobSocket = null;
            }
          }),
        );
      }
      if (bobSocket !== null) {
        await (bobSocket as AppWebSocket).close();
      }

      const result = {
        label: process.env.BENCH_LABEL ?? "unlabelled",
        loadedMessages: MESSAGE_COUNT,
        scenarios: {
          keystroke: summarize(typing),
          ownSend: summarize(ownSend),
          messageCreated: summarize(incoming),
          reactionAdded: summarize(reactions),
          otherChannelMessage: summarize(otherChannel),
          presenceChange: summarize(presence),
        },
      };
      console.log(JSON.stringify(result, null, 2));
      if (process.env.BENCH_OUT !== undefined) {
        await appendFile(process.env.BENCH_OUT, `${JSON.stringify(result)}\n`);
      }

      // Did the work happen: typing committed, and each realtime scenario saw its event.
      expect(typing.every((s) => s.inputKind === "key" && s.commits > 0)).toBe(true);
      expect(result.scenarios.messageCreated.wsTypes).toContain("message.created");
      expect(result.scenarios.reactionAdded.wsTypes).toContain("reaction.updated");
      expect(result.scenarios.otherChannelMessage.wsTypes).toContain("message.created");
      expect(result.scenarios.presenceChange.wsTypes).toContain("presence.updated");
    },
    {
      env: {
        MESSAGE_SEND_RATE_LIMIT_MAX: "100000",
        REACTION_TOGGLE_RATE_LIMIT_MAX: "100000",
      },
    },
  );
});
