export interface PollOptions {
  /** Total time to keep polling before failing. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Delay between attempts. Defaults to 50 ms. */
  intervalMs?: number;
  /** Human-readable description of what is being waited for. */
  description?: string;
  /** Aborting stops polling immediately with the abort reason (or a generic error). */
  signal?: AbortSignal;
}

export class PollTimeoutError extends Error {
  readonly lastError: unknown;

  constructor(message: string, lastError?: unknown) {
    super(message);
    this.name = "PollTimeoutError";
    this.lastError = lastError;
  }
}

function abortReason(signal: AbortSignal): Error {
  const { reason } = signal;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(reason === undefined ? "Polling was aborted" : String(reason));
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Repeatedly evaluates `check` until it returns a truthy value or the timeout
 * expires. Errors thrown by `check` are treated as "not ready yet" and the last
 * one is reported if the poll times out. Prefer this over fixed sleeps.
 */
export async function pollUntil<T>(
  check: () => T | Promise<T>,
  options: PollOptions = {},
): Promise<NonNullable<T>> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 50;
  const description = options.description ?? "condition";
  const { signal } = options;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let sawError = false;

  for (;;) {
    if (signal?.aborted) {
      throw abortReason(signal);
    }

    try {
      const result = await check();
      if (result) {
        return result as NonNullable<T>;
      }
      sawError = false;
    } catch (error) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      lastError = error;
      sawError = true;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const detail = sawError
        ? ` Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
        : "";
      throw new PollTimeoutError(
        `Timed out after ${timeoutMs}ms waiting for ${description}.${detail}`,
        sawError ? lastError : undefined,
      );
    }
    await delay(Math.min(intervalMs, remaining), signal);
  }
}
