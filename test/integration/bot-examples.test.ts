/** The bots that docs/bots.md tells people to run, as programs of their own against a real Confab. */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AuthSessionResponse,
  Message,
  MessageListResponse,
  SendMessageResponse,
  ThreadResponse,
} from "../../src/shared/api";
import type { BotKeyResponse } from "../../src/shared/bots";
import {
  completeFirstRunSetup,
  createChannel,
  startApp,
  uniqueHandle,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";

const ROOT = path.resolve(import.meta.dirname, "../..");
const ASSISTANT = path.join(ROOT, "examples/ai-assistant.mjs");
const WAIT = { timeout: 10_000, interval: 50 };

interface ClaudeRequest {
  model: string;
  system: string;
  messages: { content: string }[];
}

describe("the bots in the guide", () => {
  let app: RunningApp;
  let dana: HttpClient;
  let password: string;
  let folder: string;
  let claude: Server;
  let asked: ClaudeRequest[];
  let answerWith: { status: number; body: object };
  const running: ChildProcess[] = [];
  const proxies: Server[] = [];

  const says = (text: string, stopReason = "end_turn") => ({
    status: 200,
    body: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-6",
      content: text === "" ? [] : [{ type: "text", text }],
      stop_reason: stopReason,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

  beforeAll(async () => {
    app = await startApp({ env: { BOT_WRITE_RATE_LIMIT_MAX: "100" } });
    password = uniquePassword("bot-examples");
    dana = (await completeFirstRunSetup(app, { password, displayName: "Dana Admin" })).client;
    folder = await mkdtemp(path.join(tmpdir(), "confab-bot-examples-"));
    // Stands in for the Claude API.
    claude = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk: Buffer) => (text += chunk.toString()));
      request.on("end", () => {
        const isRightKey = request.headers.authorization === "Bearer right";
        const { status, body } = !isRightKey
          ? {
              status: 401,
              body: {
                type: "error",
                error: { type: "authentication_error", message: "wrong key" },
              },
            }
          : request.method === "GET"
            ? { status: 200, body: { id: "claude-opus-5-6", type: "model" } }
            : answerWith;
        if (isRightKey && request.method === "POST") {
          asked.push(JSON.parse(text) as ClaudeRequest);
        }
        response.writeHead(status, {
          "content-type": "application/json",
          "x-should-retry": "false",
        });
        response.end(JSON.stringify(body));
      });
    }).listen(0, "127.0.0.1");
    await once(claude, "listening");
  }, 60_000);

  beforeEach(() => {
    asked = [];
    answerWith = says("On Tuesday.");
  });

  afterEach(async () => {
    await Promise.all(running.splice(0).map(stop));
    for (const proxy of proxies.splice(0)) {
      proxy.closeAllConnections();
      proxy.close();
    }
  });

  afterAll(async () => {
    claude?.close();
    await app?.stop();
    await rm(folder, { recursive: true, force: true });
  });

  async function stop(program: ChildProcess): Promise<void> {
    if (program.exitCode === null && program.signalCode === null) {
      program.kill("SIGKILL");
      await once(program, "exit");
    }
  }

  const addressOf = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Stands between a bot and Confab, and decides about each request. */
  async function startProxy(decide: (url: string) => "forward" | "hang" | "drop"): Promise<string> {
    const forward = async (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk as Buffer);
      }
      const answer = await fetch(`${app.baseUrl}${request.url}`, {
        method: request.method,
        headers: {
          authorization: request.headers.authorization!,
          "content-type": "application/json",
        },
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      });
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(await answer.text());
    };
    const proxy = createServer((request, response) => {
      const decision = decide(request.url!);
      if (decision === "drop") {
        request.socket.destroy();
      } else if (decision === "forward") {
        forward(request, response).catch(() => response.destroy());
      }
    }).listen(0, "127.0.0.1");
    proxies.push(proxy);
    await once(proxy, "listening");
    return addressOf(proxy);
  }

  function start(
    file: string,
    key: string,
    { claudeKey = "right", confabUrl = app.baseUrl, claudeUrl = addressOf(claude) } = {},
  ) {
    const program = spawn(process.execPath, [file], {
      env: {
        PATH: process.env.PATH,
        CONFAB_URL: confabUrl,
        CONFAB_BOT_KEY: key,
        ANTHROPIC_API_KEY: claudeKey,
        ANTHROPIC_BASE_URL: claudeUrl,
      },
    });
    running.push(program);
    const output = { text: "" };
    program.stdout.on("data", (chunk: Buffer) => (output.text += chunk.toString()));
    program.stderr.on("data", (chunk: Buffer) => (output.text += chunk.toString()));
    return { program, output };
  }

  async function makeBot(): Promise<BotKeyResponse> {
    const handle = uniqueHandle("helper");
    const made = await dana.post("/api/bots", {
      json: { displayName: "Helper", handle, password },
    });
    expect(made.status, made.bodyText).toBe(201);
    return made.json<BotKeyResponse>();
  }

  /** A bot in a Channel of its own. */
  async function setUp() {
    const { bot, key } = await makeBot();
    const { channel } = await createChannel(dana);
    await dana.post(`/api/channels/${channel.id}/members`, {
      json: { userId: bot.id },
    });
    const messages = `/api/conversations/${channel.id}/messages`;
    const send = async (url: string, body: string): Promise<Message> => {
      const sent = await dana.post(url, {
        json: { body, clientMessageId: uniqueHandle("c") },
      });
      expect(sent.status, sent.bodyText).toBe(201);
      return sent.json<SendMessageResponse>().message;
    };
    const thread = (root: Message) => `/api/conversations/${channel.id}/threads/${root.id}`;
    return {
      bot,
      key,
      channelId: channel.id,
      post: (body: string) => send(messages, body),
      reply: (root: Message, body: string) => send(`${thread(root)}/replies`, body),
      list: async () => (await dana.get(messages)).json<MessageListResponse>().messages,
      answers: async (root: Message) =>
        (await dana.get(thread(root)))
          .json<ThreadResponse>()
          .replies.filter(({ author }) => author.id === bot.id)
          .map(({ body }) => body),
    };
  }

  it("answers with the twelve-line bot, copied from the guide", async () => {
    const guide = await readFile(path.join(ROOT, "docs/bots.md"), "utf8");
    const code = /```js\n([\s\S]*?)```/.exec(guide)![1]!;
    const file = path.join(folder, "bot.mjs");
    await writeFile(file, code);
    const { bot, key, post, answers } = await setUp();
    const early = await post(`@${bot.handle} are you there?`);
    const { program } = start(file, key);
    await vi.waitFor(async () => expect(await answers(early)).toEqual(["Hello, Dana Admin!"]), WAIT);
    const next = await post(`@${bot.handle} hi`);
    await vi.waitFor(async () => expect(await answers(next)).toEqual(["Hello, Dana Admin!"]), WAIT);
    // It ends when its key does, instead of asking again and again.
    await dana.delete(`/api/bots/${bot.id}`);
    await vi.waitFor(() => expect(program.exitCode).toBe(1), {
      ...WAIT,
      timeout: 15_000,
    });
  }, 40_000);

  it("answers a mention with Claude, from the whole Thread and nothing else", async () => {
    const { bot, key, post, reply, list, answers } = await setUp();
    await post("Not about the bot");
    const root = await post("When do we ship?");
    await reply(root, "Tuesday, I think");
    const { output } = start(ASSISTANT, key);
    await vi.waitFor(() => expect(output.text).toContain("Ready."), WAIT);
    await reply(root, `@${bot.handle} so when?`);
    await vi.waitFor(async () => expect(await answers(root)).toEqual(["On Tuesday."]), WAIT);

    expect(asked).toHaveLength(1);
    const { content } = asked[0]!.messages[0]!;
    expect(content).toMatch(/Dana Admin @\S+, .+:\nWhen do we ship\?/);
    expect(content).toContain("Tuesday, I think");
    expect(content).toContain(`Answer this message:\n\nDana Admin`);
    expect(content).not.toContain("Not about the bot");
    // A Reply that doesn't mention it isn't a question, and the eyes go once it has answered.
    await reply(root, "Thanks!");
    const other = await post(`@${bot.handle} and the notes?`);
    await vi.waitFor(async () => expect(await answers(other)).toEqual(["On Tuesday."]), WAIT);
    expect(asked).toHaveLength(2);
    await vi.waitFor(async () => {
      const last = (await list()).find(({ id }) => id === other.id);
      expect(last!.reactions).toEqual([]);
    }, WAIT);
  }, 40_000);

  it("answers once and clears its eyes, although it was killed before it could confirm", async () => {
    const { bot, key, post, answers, list } = await setUp();
    const question = await post(`@${bot.handle} when?`);
    let hasAnswered = false;
    const between = await startProxy((url) => {
      hasAnswered ||= url.endsWith("/replies");
      return hasAnswered && url.endsWith("/updates") ? "hang" : "forward";
    });
    const first = start(ASSISTANT, key, { confabUrl: between });
    await vi.waitFor(async () => expect(await answers(question)).toHaveLength(1), WAIT);
    await stop(first.program);

    answerWith = says("On Wednesday.");
    const next = await post(`@${bot.handle} and now?`);
    start(ASSISTANT, key);
    await vi.waitFor(async () => expect(await answers(next)).toEqual(["On Wednesday."]), WAIT);
    expect(asked).toHaveLength(3);
    expect(await answers(question)).toEqual(["On Tuesday."]);
    const again = (await list()).find(({ id }) => id === question.id);
    expect(again!.reactions).toEqual([]);
  }, 40_000);

  it("starts while Confab and Claude can't be reached, and answers later", async () => {
    const { bot, key, post, answers } = await setUp();
    let isDown = true;
    const between = await startProxy(() => (isDown ? "drop" : "forward"));
    const { output } = start(ASSISTANT, key, {
      confabUrl: between,
      claudeUrl: "http://127.0.0.1:9",
    });
    await vi.waitFor(() => {
      expect(output.text).toContain("Can't reach Claude yet");
      expect(output.text).toContain("Can't reach Confab, trying again");
    }, WAIT);
    isDown = false;
    const question = await post(`@${bot.handle} there?`);
    await vi.waitFor(
      async () => expect(await answers(question)).toEqual([expect.stringMatching(/^Sorry, /)]),
      { ...WAIT, timeout: 20_000 },
    );
  }, 40_000);

  it("never answers another bot", async () => {
    const { bot, key, channelId, post, answers } = await setUp();
    const other = await makeBot();
    await dana.post(`/api/channels/${channelId}/members`, {
      json: { userId: other.bot.id },
    });
    const sent = await fetch(`${app.baseUrl}/api/bot/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${other.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: `@${bot.handle} let's talk` }),
    });
    expect(sent.status).toBe(201);
    const question = await post(`@${bot.handle} when?`);
    start(ASSISTANT, key);
    await vi.waitFor(async () => expect(await answers(question)).toHaveLength(1), WAIT);
    expect(asked).toHaveLength(1);
  }, 40_000);

  it("says so when Claude fails or declines, and goes on", async () => {
    const { bot, key, post, answers } = await setUp();
    start(ASSISTANT, key);
    answerWith = {
      status: 529,
      body: {
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded" },
      },
    };
    const failed = await post(`@${bot.handle} one`);
    await vi.waitFor(
      async () => expect(await answers(failed)).toEqual([expect.stringMatching(/^Sorry, /)]),
      WAIT,
    );
    answerWith = says("On Tues", "max_tokens");
    const cut = await post(`@${bot.handle} and?`);
    await vi.waitFor(
      async () => expect(await answers(cut)).toEqual(["On Tues\n\n(This answer was cut off.)"]),
      WAIT,
    );
    answerWith = says("", "refusal");
    const declined = await post(`@${bot.handle} two`);
    await vi.waitFor(
      async () => expect(await answers(declined)).toEqual(["I can't help with that."]),
      WAIT,
    );
  }, 40_000);

  it("stops at the start, and says why, when a key is wrong", async () => {
    const { key } = await setUp();
    const wrongBotKey = start(ASSISTANT, `bot_${"x".repeat(43)}`);
    const wrongClaudeKey = start(ASSISTANT, key, { claudeKey: "wrong" });
    await vi.waitFor(() => {
      expect(wrongBotKey.program.exitCode).toBe(1);
      expect(wrongClaudeKey.program.exitCode).toBe(1);
    }, WAIT);
    expect(wrongBotKey.output.text).toContain("That bot key is not valid.");
    expect(wrongClaudeKey.output.text).toContain("wrong key");
  }, 40_000);
});
