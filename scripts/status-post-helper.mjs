// Runs in a throwaway container on the project's backend network
// (scripts/lib/status-post.mjs): posts the status on its standard input to the
// Worker with the mounted token, and prints one JSON line saying what happened. It
// prints only fixed words: an error's message could quote the token.
import fs from "node:fs";

const [url = "http://workerd:8787/api/internal/backup-status", tokenFile = "/in/token"] = process.argv.slice(2);
/** How long the request may take; the host removes the container after STATUS_POST_RUN_TIMEOUT_MS in any case. */
const REQUEST_TIMEOUT_MS = 5_000;

async function post() {
  let token;
  try {
    token = fs.readFileSync(tokenFile, "utf8").trim();
  } catch {
    return { error: "token_unreadable" };
  }
  if (!/^[\x21-\x7e]{32,512}$/.test(token)) {
    return { error: "token_invalid" };
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  if (body.length === 0) {
    return { error: "status_missing" };
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { status: response.status };
  } catch {
    return { error: "unreachable" };
  }
}

process.stdout.write(`${JSON.stringify(await post())}\n`);
process.exit(0);
