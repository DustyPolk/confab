# Bots

A bot is a program that takes part in Channels under its own name. It runs on your computer, or anywhere
else that can reach your Confab. It needs no public address.

## Make a bot

1. In Confab, open your profile and choose **Bots**.
2. Enter a name and a Handle, such as `helper`, and your password. Then choose **Make bot**.
3. Copy the key. Confab shows it only once. Anyone who has it can read and post as the bot.
4. Open a Channel, open its Members list, and add the bot like a person.

A bot can be in a Channel only while you are in it too.

## Run a ten-line bot

You need [Node.js](https://nodejs.org) 22 or newer.

1. Make a folder for the bot. In it, make a file called `.env` with your Confab's address and the key:

   ```sh
   CONFAB_URL=https://chat.example.com
   CONFAB_BOT_KEY=bot_...
   ```

2. Next to it, make a file called `bot.mjs`:

   ```js
   async function confab(path, body) {
     const headers = { authorization: `Bearer ${process.env.CONFAB_BOT_KEY}`, "content-type": "application/json" };
     const response = await fetch(`${process.env.CONFAB_URL}/api/bot${path}`, { method: "POST", headers, body: JSON.stringify(body) });
     if (!response.ok) throw new Error(await response.text());
     return response.json();
   }
   for (let after = null; ; ) {
     const { messages, cursor } = await confab("/updates", { after, wait: 10 });
     for (const { id, author, mentionsBot } of messages)
       if (mentionsBot && author.kind === "person") await confab(`/messages/${id}/replies`, { text: `Hello, ${author.displayName}!`, id: `answer-${id}` });
     after = cursor;
   }
   ```

3. Start it:

   ```sh
   node --env-file=.env bot.mjs
   ```

4. In the Channel, write `@helper hi`. The bot answers in a Thread. Press Ctrl+C to stop it.

This bot stops at the first error. A bot that should keep running has to try again when Confab can't be
reached. The assistant below does that.

## Run the AI assistant

[`examples/ai-assistant.mjs`](../examples/ai-assistant.mjs) answers with Claude when somebody mentions it.
It needs your own key for the Claude API, from the [Claude Console](https://platform.claude.com). Anthropic
bills you for each answer.

1. Make a new folder with a `.env` file as above, and add a line with your key:

   ```sh
   ANTHROPIC_API_KEY=sk-ant-...
   ```

2. In that folder, get the assistant and the library it uses:

   ```sh
   curl -O https://raw.githubusercontent.com/DustyPolk/confab/main/examples/ai-assistant.mjs
   npm install @anthropic-ai/sdk@1
   ```

3. Start it:

   ```sh
   node --env-file=.env ai-assistant.mjs
   ```

4. When it says `Ready`, mention it in a Channel. It reacts with 👀 while it works, and then answers in a
   Thread. Mention it again for each new question.

**What leaves your Confab:** each Thread in which somebody mentions the assistant goes to Anthropic, with the
names and Handles of the people who wrote in it. Tell the people in the Channel. Nothing else is sent, even
if you let the bot read every Message. The model it uses, Claude Opus 5.6, requires Anthropic to keep the
data for 30 days.

To change the model or what the assistant is told to do, edit `MODEL` and `INSTRUCTIONS` at the top of the
file.

## Good to know when you write your own

- **Confirm after the work.** `cursor` tells Confab that you handled the Messages of that answer. Until you
  send it back as `after`, you get them again. So a crash loses nothing.
- **Give each answer an `id`** made from the Message's ID. If your bot answers the same Message again, Confab
  doesn't post a second answer. It returns the first one, or `409` if the text is different.
- **Answer only people**, not other bots, or two bots can answer each other forever.
- **Choose what it reads.** A new bot gets Messages that mention it, and the Threads it takes part in. You
  can let it read everything in its Channels, under **Bots** in your profile. The Members list tells everyone.
- **Treat what it reads as text from strangers.** Be careful with a bot that runs commands or changes things
  because a Message says so.
- **After you change your password**, the bot needs a new key.

[Bots in the feature reference](v1-feature-reference.md#bots) lists every request, the fields of a Message,
and the limits.
