import { SLACK_IMPORT_MAX_BODY_BYTES } from "../../shared/slack-import";

/** JSON has at most three bytes for each of its characters. */
const MAX_BATCH_LENGTH = Math.floor(SLACK_IMPORT_MAX_BODY_BYTES / 3) - 1_000;

/** Cuts a list into parts that one request can have. */
export function* inBatches<T>(items: readonly T[], max: number, maxLength = MAX_BATCH_LENGTH): Generator<T[]> {
  let batch: T[] = [];
  let length = 0;
  for (const item of items) {
    const size = JSON.stringify(item).length + 1;
    if (batch.length > 0 && (batch.length === max || length + size > maxLength)) {
      yield batch;
      batch = [];
      length = 0;
    }
    batch.push(item);
    length += size;
  }
  if (batch.length > 0) {
    yield batch;
  }
}

/** Puts small parts together, because most days of most Channels have only a few Messages. */
export async function* joined<T>(parts: AsyncIterable<T[]>, min: number): AsyncGenerator<T[]> {
  let waiting: T[] = [];
  for await (const part of parts) {
    waiting = [...waiting, ...part];
    if (waiting.length >= min) {
      yield waiting;
      waiting = [];
    }
  }
  if (waiting.length > 0) {
    yield waiting;
  }
}
