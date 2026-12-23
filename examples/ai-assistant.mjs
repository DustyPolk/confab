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
You get the whole thread, and the message in it to answer. Your answer is posted in that thread.
Keep it short, and use Markdown only where it helps. Say so when you don't know something. You see only
this thread, not the rest of the chat, and you can't do anything besides answer.`;
const MAX_ANSWER_LENGTH = 10_000;

const { CONFAB_URL, CONFAB_BOT_KEY } = process.env;
if (!CONFAB_URL || !CONFAB_BOT_KEY) {
  console.error("Set CONFAB_URL and CONFAB_BOT_KEY first. docs/bots.md says how.");
  process.exit(1);
}
const claude = new Anthropic();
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
        headers: { authorization: `Bearer ${CONFAB_BOT_KEY}`, "content-type": "application/json" },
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

/** The Thread as Claude reads it, with who wrote what. */
function transcript(messages) {
  return messages
    .map(({ author, createdAt, text }) => {
      const bot = author.kind === "person" ? "" : ` (${author.kind})`;
      return `${author.displayName} @${author.handle}${bot}, ${createdAt}:\n${text}`;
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
    const text = answer.content.flatMap((part) => (part.type === "text" ? part.text : [])).join("");
    return text.trim().slice(0, MAX_ANSWER_LENGTH) || "I have no answer to that.";
  } catch (error) {
    if (!(error instanceof Anthropic.APIError)) {
      throw error;
    }
    console.error(`Claude gave no answer: ${error.message}`);
    return "Sorry, I couldn't get an answer. Please ask me again later.";
  }
}

async function answer(message) {
  const path = `/messages/${message.id}`;
  try {
    await confab("POST", `${path}/reactions`, { emoji: "👀" });
    const { messages: thread } = await confab("GET", `${path}/thread`);
    const text = await askClaude(thread, message);
    // The same ID for the same question, so that Confab never posts a second answer to it.
    await confab("POST", `${path}/replies`, { text, id: `answer-${message.id}` });
    await confab("DELETE", `${path}/reactions/${encodeURIComponent("👀")}`);
  } catch (error) {
    // Deleted meanwhile, answered before a restart, or in a Channel the bot has left.
    if (!(error instanceof Refused) || error.status === 401) {
      throw error;
    }
    console.error(`No answer to ${message.id}. ${error.message}`);
  }
}

try {
  // Costs nothing, and shows a wrong key now instead of at the first question.
  await claude.models.retrieve(MODEL);
  await confab("GET", "/channels");
  let after = null;
  console.log("Ready. Mention the bot in a Channel it was added to.");
  for (;;) {
    const { messages, cursor } = await confab("POST", "/updates", { after, wait: 10 });
    for (const message of messages) {
      // Only people, so that two bots can't answer each other forever.
      if (message.mentionsBot && message.author.kind === "person") {
        await answer(message);
      }
    }
    // Sent with the next request, this says that these are done. After a crash they come again.
    after = cursor;
  }
} catch (error) {
  const isExpected = error instanceof Refused || error instanceof Anthropic.AnthropicError;
  console.error(isExpected ? error.message : error);
  process.exit(1);
}
