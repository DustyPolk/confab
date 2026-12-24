/**
 * An AI assistant for Confab. When someone mentions it, it reads the Thread and answers there.
 *
 * docs/bots.md says how to start it. It needs three settings:
 *   CONFAB_URL          where your Confab is, such as https://chat.example.com
 *   CONFAB_BOT_KEY      the bot's key, from your profile, under Bots
 *   ANTHROPIC_API_KEY   your key for the Claude API, which bills you for the answers
 *
 * Every Thread it is mentioned in goes to Anthropic, the company that runs the Claude API.
 */
import Anthropic from "@anthropic-ai/sdk";

const MODEL = "claude-opus-5-6";
const INSTRUCTIONS = `You are an assistant in a team chat. People mention you when they want your help.
You get the thread, with its newest 200 replies, and the message in it to answer. Your answer is posted
in that thread. Keep it short, and use Markdown only where it helps. Say so when you don't know
something. You see only this thread, not the rest of the chat, and you can't do anything besides answer.`;
const MAX_ANSWER_LENGTH = 10_000;

const { CONFAB_URL, CONFAB_BOT_KEY } = process.env;
if (!URL.canParse(CONFAB_URL) || !CONFAB_BOT_KEY) {
  console.error("Set CONFAB_URL (with https://) and CONFAB_BOT_KEY first. docs/bots.md says how.");
  process.exit(1);
}
// A question that hangs holds up the next ones, so give up sooner than the library's ten minutes.
const claude = new Anthropic({ timeout: 180_000 });
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

class Refused extends Error {
  constructor(status, message) {
    super(`Confab answered ${status}: ${message}`);
    this.status = status;
  }
}

/** Asks Confab, and keeps trying while it can't be reached or is busy. */
async function confab(method, path, body) {
  for (;;) {
    let response;
    try {
      response = await fetch(new URL(`/api/bot${path}`, CONFAB_URL), {
        method,
        headers: {
          authorization: `Bearer ${CONFAB_BOT_KEY}`,
          "content-type": "application/json",
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        return await response.json();
      }
    } catch (error) {
      console.error(`Can't reach Confab, trying again: ${error.cause?.message ?? error.message}`);
      await sleep(5);
      continue;
    }
    if (response.status !== 429 && response.status < 500) {
      const problem = await response.json().catch(() => null);
      throw new Refused(response.status, problem?.error?.message ?? "no reason given");
    }
    await sleep(Number(response.headers.get("retry-after")) || 5);
  }
}

/** Goes on after a refusal, such as a Message deleted meanwhile, unless the key itself is refused. */
function logRefusal(error) {
  if (!(error instanceof Refused) || error.status === 401) {
    throw error;
  }
  console.error(error.message);
}

/** The Thread as Claude reads it, with who wrote what. */
function transcript(messages) {
  return messages
    .map(({ author, createdAt, text, fromSlack }) => {
      const bot = author.kind === "person" ? "" : ` (${author.kind})`;
      const source = fromSlack ? " (imported from Slack, author not verified)" : "";
      return `${author.displayName} @${author.handle}${bot}${source}, ${createdAt}:\n${text}`;
    })
    .join("\n\n---\n\n");
}

async function askClaude(thread, question) {
  try {
    const answer = await claude.beta.messages.create({
      model: MODEL,
      max_tokens: 16_000,
      output_config: { effort: "medium" },
      // Lets another Claude model answer when this one declines.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: INSTRUCTIONS,
      messages: [
        {
          role: "user",
          content: `The thread:\n\n${transcript(thread)}\n\nAnswer this message:\n\n${transcript([question])}`,
        },
      ],
    });
    if (answer.stop_reason === "refusal") {
      return "I can't help with that.";
    }
    const parts = answer.content.flatMap((part) => (part.type === "text" ? part.text : []));
    const text = parts.join("").trim();
    if (answer.stop_reason !== "end_turn" || text.length > MAX_ANSWER_LENGTH) {
      return `${text.slice(0, MAX_ANSWER_LENGTH - 100)}\n\n(This answer was cut off.)`.trim();
    }
    return text || "I have no answer to that.";
  } catch (error) {
    console.error(`Claude gave no answer: ${error.message}`);
    return "Sorry, I couldn't get an answer. Please ask me again later.";
  }
}

async function answer(message) {
  const path = `/messages/${message.id}`;
  await confab("POST", `${path}/reactions`, { emoji: "👀" }).catch(logRefusal);
  try {
    const { messages: thread } = await confab("GET", `${path}/thread`);
    const text = await askClaude(thread, message);
    // The same ID for the same question. If this ran before a crash, Confab keeps the first answer and
    // refuses this one.
    await confab("POST", `${path}/replies`, { text, id: `answer-${message.id}` });
  } catch (error) {
    logRefusal(error);
  }
  await confab("DELETE", `${path}/reactions/${encodeURIComponent("👀")}`).catch(logRefusal);
}

/** Costs nothing, and shows a wrong key now instead of at the first question. */
async function checkClaude() {
  try {
    await claude.models.retrieve(MODEL);
  } catch (error) {
    if (!(error instanceof Anthropic.APIError) || [401, 403, 404].includes(error.status)) {
      throw error;
    }
    console.error(`Can't reach Claude yet: ${error.message}`);
  }
}

try {
  await checkClaude();
  await confab("GET", "/channels");
  let after = null;
  console.log("Ready. Mention the bot in a Channel it was added to.");
  for (;;) {
    const { messages, cursor } = await confab("POST", "/updates", {
      after,
      wait: 10,
    });
    for (const message of messages) {
      // Only people, so that two bots can't answer each other forever.
      if (message.mentionsBot && message.author.kind === "person") {
        await answer(message);
      }
    }
    if (messages.length === 0) {
      // Another program with the same key ends this one's wait, and they would do so without a pause.
      await sleep(1);
    }
    // Sent with the next request, this says that these are done. After a crash they come again.
    after = cursor;
  }
} catch (error) {
  const isExpected = error instanceof Refused || error instanceof Anthropic.AnthropicError;
  console.error(isExpected ? error.message : error);
  process.exit(1);
}
