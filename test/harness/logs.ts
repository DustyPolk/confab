export interface WaitForLogOptions {
  timeoutMs?: number;
  description?: string;
}

export class LogTimeoutError extends Error {
  readonly streamName: string;
  readonly pattern: string;
  readonly capturedText: string;

  constructor(streamName: string, pattern: string, timeoutMs: number, capturedText: string) {
    const tail = capturedText.length > 2000 ? capturedText.slice(-2000) : capturedText;
    super(
      `Timed out after ${timeoutMs}ms waiting for ${pattern} on ${streamName} logs. Captured output:\n${tail || "(empty)"}`,
    );
    this.name = "LogTimeoutError";
    this.streamName = streamName;
    this.pattern = pattern;
    this.capturedText = capturedText;
  }
}

function lineContaining(text: string, index: number): string {
  const start = Math.max(text.lastIndexOf("\n", index - 1), text.lastIndexOf("\r", index - 1)) + 1;
  const nextNewline = text.indexOf("\n", index);
  const nextCarriage = text.indexOf("\r", index);
  const candidates = [nextNewline, nextCarriage].filter((value) => value >= 0);
  const end = candidates.length > 0 ? Math.min(...candidates) : text.length;
  return text.slice(start, end);
}

/**
 * Captures a text stream (stdout/stderr of the app under test) and lets tests
 * wait for a line matching a pattern, for example the setup token logged at
 * startup. Waits are event-driven and bounded by a timeout; they do not poll.
 */
export class LogCapture {
  readonly name: string;
  private chunks: string[] = [];
  private fullText = "";
  private readonly listeners = new Set<() => void>();

  constructor(name: string) {
    this.name = name;
  }

  append(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }
    this.chunks.push(chunk);
    this.fullText += chunk;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  get text(): string {
    return this.fullText;
  }

  get lines(): string[] {
    return this.fullText.split(/\r\n|\n|\r/).filter((line) => line.length > 0);
  }

  private matchLine(pattern: RegExp | string): string | undefined {
    if (typeof pattern === "string") {
      const index = this.fullText.indexOf(pattern);
      return index === -1 ? undefined : lineContaining(this.fullText, index);
    }
    const nonGlobal = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
    const match = nonGlobal.exec(this.fullText);
    return match === null ? undefined : lineContaining(this.fullText, match.index);
  }

  waitFor(pattern: RegExp | string, options: WaitForLogOptions = {}): Promise<string> {
    const timeoutMs = options.timeoutMs ?? 5_000;
    const description =
      options.description ?? (typeof pattern === "string" ? JSON.stringify(pattern) : pattern.toString());

    const existing = this.matchLine(pattern);
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }

    return new Promise<string>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.listeners.delete(onAppend);
      };
      const onAppend = (): void => {
        const line = this.matchLine(pattern);
        if (line !== undefined) {
          cleanup();
          resolve(line);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new LogTimeoutError(this.name, description, timeoutMs, this.fullText));
      }, timeoutMs);
      this.listeners.add(onAppend);
    });
  }
}
