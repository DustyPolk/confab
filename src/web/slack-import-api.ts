/** HTTP client of a Slack import, and the loops that send, publish, and remove one in parts. */
import {
  SLACK_IMPORT_MAX_CHANNELS,
  SLACK_IMPORT_MAX_MESSAGES,
  SLACK_IMPORT_MAX_PEOPLE,
  type SlackImport,
  type SlackImportListResponse,
  type SlackImportMessagesResponse,
  type SlackImportRemoveResponse,
  type SlackImportResponse,
} from "../shared/slack-import";
import { requestJson } from "./api";
import { inBatches, joined } from "./slack-export/batches";
import type { SlackExport } from "./slack-export/read-export";
import { ApiRequestError } from "./transport";

const BASE = "/api/admin/slack-imports";
const pathOf = (importId: string): string => `${BASE}/${encodeURIComponent(importId)}`;

/** How long to wait before each further try. Then it is up to the Admin. */
const RETRY_AFTER_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 30_000];

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });

/** No answer, a server that restarts, or too many requests. Every part can be sent again. */
const isPassing = (error: unknown): boolean =>
  error instanceof ApiRequestError && (error.status === 0 || error.status === 429 || error.status >= 502);

async function send<T>(method: "POST" | "DELETE", path: string, signal: AbortSignal, body?: object): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await requestJson<T>(path, {
        method,
        signal,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      const wait = RETRY_AFTER_MS[attempt];
      if (signal.aborted || wait === undefined || !isPassing(error)) {
        throw error;
      }
      await pause(wait, signal);
    }
  }
}

export async function fetchSlackImports(signal?: AbortSignal): Promise<SlackImport[]> {
  return (await requestJson<SlackImportListResponse>(BASE, { method: "GET", signal })).imports;
}

/**
 * Sends an export, or the rest of it when a part is there already. `onProgress` gets how many Messages are on the
 * server.
 */
export async function sendSlackExport(
  file: SlackExport,
  onProgress: (messages: number) => void,
  signal: AbortSignal,
): Promise<SlackImport> {
  let { import: current } = await send<SlackImportResponse>("POST", BASE, signal, { source: file.source });
  if (current.status !== "importing") {
    return current;
  }
  const path = pathOf(current.id);
  for (const people of inBatches(file.people, SLACK_IMPORT_MAX_PEOPLE)) {
    ({ import: current } = await send<SlackImportResponse>("POST", `${path}/people`, signal, { people }));
  }
  const listed = file.channels.map(({ messages: _, ...channel }) => channel);
  for (const channels of inBatches(listed, SLACK_IMPORT_MAX_CHANNELS)) {
    ({ import: current } = await send<SlackImportResponse>("POST", `${path}/channels`, signal, { channels }));
  }
  const arrived = new Map(current.channels.map((channel) => [channel.key, channel]));
  let messages = current.channels.reduce((sum, channel) => sum + channel.messages, 0);
  onProgress(messages);
  for (const { key } of file.channels) {
    const days = file.readMessages(key, arrived.get(key)?.lastTs ?? "");
    for await (const part of joined(days, SLACK_IMPORT_MAX_MESSAGES)) {
      for (const batch of inBatches(part, SLACK_IMPORT_MAX_MESSAGES)) {
        const { channel } = await send<SlackImportMessagesResponse>("POST", `${path}/messages`, signal, {
          channel: key,
          messages: batch,
        });
        messages += channel.messages - (arrived.get(key)?.messages ?? 0);
        arrived.set(key, channel);
        onProgress(messages);
      }
    }
  }
  return { ...current, channels: current.channels.map((channel) => arrived.get(channel.key) ?? channel) };
}

export async function publishSlackImport(importId: string, signal: AbortSignal): Promise<SlackImport> {
  for (;;) {
    const { import: current } = await send<SlackImportResponse>("POST", `${pathOf(importId)}/publish`, signal);
    if (current.status === "published") {
      return current;
    }
  }
}

export async function removeSlackImport(importId: string, signal: AbortSignal): Promise<void> {
  for (let done = false; !done; ) {
    try {
      ({ done } = await send<SlackImportRemoveResponse>("DELETE", pathOf(importId), signal));
    } catch (error) {
      // The last answer got lost, or another tab was faster.
      done = error instanceof ApiRequestError && error.code === "slack_import_not_found";
      if (!done) {
        throw error;
      }
    }
  }
}
