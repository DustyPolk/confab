/**
 * SMTP submission client over a small socket-shaped interface, so the whole
 * conversation can be tested against an in-memory fake and run on workerd's
 * `cloudflare:sockets` in production.
 *
 * Rules this file keeps:
 * - Every await races a timer. A socket's `close()` is never awaited, because
 *   closing a connect that never completes held a request open for 132 s.
 * - TLS that was asked for and not established ends the send. There is no
 *   fallback to plaintext, and nothing is authenticated or sent first.
 * - Replies are read with hard size limits.
 */
import { base64Utf8, dotStuff } from "./mime";
import type { MailConfig, MailCredentials, SendResult, SmtpStep } from "./types";

/** The part of a socket the client uses. workerd's `Socket` satisfies it. */
export interface SmtpSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /** Resolves when the connection is open, rejects when it cannot be made. */
  readonly opened: Promise<unknown>;
  /** Upgrades to TLS. Both stream locks must be released first. */
  startTls(): SmtpSocket;
  /** Never awaited by the client. */
  close(): void | Promise<void>;
}

export type SmtpConnector = (target: {
  readonly host: string;
  readonly port: number;
  readonly security: MailConfig["security"];
}) => SmtpSocket;

export interface SmtpTimeouts {
  /** Opening the connection. */
  readonly connectMs: number;
  /** Each command and its reply. */
  readonly stepMs: number;
  /** The message body and the reply that follows it. */
  readonly dataMs: number;
  /** The whole conversation. */
  readonly totalMs: number;
}

export const DEFAULT_SMTP_TIMEOUTS: SmtpTimeouts = {
  connectMs: 10_000,
  stepMs: 15_000,
  dataMs: 30_000,
  totalMs: 60_000,
};

/** One reply line is at most 512 octets in RFC 5321; allow a little slack. */
const MAX_REPLY_LINE = 1024;
const MAX_REPLY_LINES = 64;
const MAX_REPLY_BYTES = 16 * 1024;
const QUIT_TIMEOUT_MS = 2_000;

export interface SmtpSendInput {
  readonly config: MailConfig;
  /** Domain announced in `EHLO`. */
  readonly clientName: string;
  readonly envelopeFrom: string;
  readonly envelopeTo: string;
  /** Complete message, CRLF line endings, not yet dot-stuffed. */
  readonly data: string;
  readonly messageId: string;
}

export interface SmtpDeps {
  readonly connect: SmtpConnector;
  readonly timeouts?: Partial<SmtpTimeouts>;
  readonly clock?: () => number;
}

interface Reply {
  readonly code: number;
  readonly lines: readonly string[];
}

/** Carries the final result out of a deeply nested step. Never leaves this file. */
class Abort extends Error {
  constructor(readonly result: SendResult) {
    super(result.kind);
  }
}

class Budget {
  private readonly deadline: number;

  constructor(
    private readonly totalMs: number,
    private readonly clock: () => number,
  ) {
    this.deadline = clock() + totalMs;
  }

  /** Races `work` against the smaller of `stepMs` and what is left of the overall deadline. */
  async run<T>(step: SmtpStep, stepMs: number, work: Promise<T>): Promise<T> {
    const remaining = this.deadline - this.clock();
    const limit = remaining <= stepMs ? "overall" : "step";
    const ms = Math.min(stepMs, remaining);
    // The losing promise may reject later; the race below already observes it.
    if (ms <= 0) {
      work.catch(() => undefined);
      throw new Abort({ kind: "timeout", step, limit: "overall" });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Abort({ kind: "timeout", step, limit })), ms);
    });
    try {
      return await Promise.race([work, expired]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

/** Reads SMTP replies from a byte stream, with size limits. */
class ReplyReader {
  private buffer = "";
  private readonly decoder = new TextDecoder();

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  /** True when bytes the server sent early are waiting unread. */
  hasBuffered(): boolean {
    return this.buffer.length > 0;
  }

  release(): void {
    this.reader.releaseLock();
  }

  async readReply(step: SmtpStep): Promise<Reply> {
    const lines: string[] = [];
    let code: number | null = null;
    let consumed = 0;
    for (;;) {
      for (;;) {
        const newline = this.buffer.indexOf("\n");
        if (newline === -1) {
          break;
        }
        const raw = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        consumed += raw.length + 1;
        if (raw.length > MAX_REPLY_LINE || consumed > MAX_REPLY_BYTES || lines.length >= MAX_REPLY_LINES) {
          throw new Abort({ kind: "protocol_error", step, problem: "reply_too_large" });
        }
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        const match = /^([2-5][0-9]{2})(?:([ -])(.*))?$/.exec(line);
        if (match === null) {
          throw new Abort({ kind: "protocol_error", step, problem: "malformed_reply" });
        }
        const lineCode = Number(match[1]);
        if (code !== null && lineCode !== code) {
          throw new Abort({ kind: "protocol_error", step, problem: "malformed_reply" });
        }
        code = lineCode;
        lines.push(match[3] ?? "");
        if (match[2] !== "-") {
          return { code: lineCode, lines };
        }
      }
      if (this.buffer.length > MAX_REPLY_LINE || consumed + this.buffer.length > MAX_REPLY_BYTES) {
        throw new Abort({ kind: "protocol_error", step, problem: "reply_too_large" });
      }
      const chunk = await this.reader.read();
      if (chunk.done) {
        throw new Abort({ kind: "protocol_error", step, problem: "connection_closed" });
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }
}

interface Capabilities {
  readonly startTls: boolean;
  readonly authMechanisms: readonly string[];
}

function parseCapabilities(reply: Reply): Capabilities {
  let startTls = false;
  const authMechanisms: string[] = [];
  for (const line of reply.lines.slice(1)) {
    const words = line.trim().toUpperCase().split(/[ =]+/);
    if (words[0] === "STARTTLS") {
      startTls = true;
    } else if (words[0] === "AUTH") {
      authMechanisms.push(...words.slice(1).filter((word) => word.length > 0));
    }
  }
  return { startTls, authMechanisms };
}

const encoder = new TextEncoder();

/** One SMTP conversation. Holds the current socket, its streams, and the budget. */
class Session {
  private socket: SmtpSocket;
  private reader: ReplyReader;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  /** True from the `startTls()` call until the first reply arrives over TLS. */
  private handshaking = false;

  constructor(
    socket: SmtpSocket,
    private readonly budget: Budget,
    private readonly timeouts: SmtpTimeouts,
  ) {
    this.socket = socket;
    this.reader = new ReplyReader(socket.readable.getReader());
    this.writer = socket.writable.getWriter();
  }

  get current(): SmtpSocket {
    return this.socket;
  }

  async waitOpen(): Promise<void> {
    try {
      await this.budget.run("connect", this.timeouts.connectMs, this.socket.opened);
    } catch (error) {
      if (error instanceof Abort) {
        throw error;
      }
      throw new Abort({ kind: "unreachable" });
    }
  }

  /** Swaps in the TLS socket. The old streams must be unlocked first. */
  upgrade(): void {
    try {
      this.reader.release();
      this.writer.releaseLock();
      this.socket = this.socket.startTls();
      this.reader = new ReplyReader(this.socket.readable.getReader());
      this.writer = this.socket.writable.getWriter();
    } catch {
      throw new Abort({ kind: "tls_failed", reason: "handshake_failed", code: null });
    }
    this.handshaking = true;
  }

  hasEarlyBytes(): boolean {
    return this.reader.hasBuffered();
  }

  async write(step: SmtpStep, text: string, stepMs: number): Promise<void> {
    try {
      await this.budget.run(step, stepMs, this.writer.write(encoder.encode(text)));
    } catch (error) {
      throw this.classify(error, step);
    }
  }

  async readReply(step: SmtpStep, stepMs: number): Promise<Reply> {
    try {
      const reply = await this.budget.run(step, stepMs, this.reader.readReply(step));
      this.handshaking = false;
      return reply;
    } catch (error) {
      throw this.classify(error, step);
    }
  }

  /** Sends one command line and reads its reply. */
  async command(step: SmtpStep, line: string, stepMs: number = this.timeouts.stepMs): Promise<Reply> {
    await this.write(step, `${line}\r\n`, stepMs);
    return this.readReply(step, stepMs);
  }

  private classify(error: unknown, step: SmtpStep): Abort {
    if (error instanceof Abort) {
      // A server that hangs up or sends junk during the TLS handshake is a TLS failure.
      if (this.handshaking && error.result.kind === "protocol_error") {
        return new Abort({ kind: "tls_failed", reason: "handshake_failed", code: null });
      }
      return error;
    }
    if (this.handshaking) {
      return new Abort({ kind: "tls_failed", reason: "handshake_failed", code: null });
    }
    return new Abort({ kind: "protocol_error", step, problem: "connection_closed" });
  }
}

const isPositive = (code: number): boolean => code >= 200 && code < 300;

function rejected(step: SmtpStep, reply: Reply): Abort {
  return new Abort({ kind: "rejected", step, code: reply.code });
}

async function greet(session: Session, clientName: string, step: "ehlo" | "tls"): Promise<Capabilities> {
  const reply = await session.command(step, `EHLO ${clientName}`);
  if (reply.code !== 250) {
    throw rejected(step, reply);
  }
  return parseCapabilities(reply);
}

async function authenticate(
  session: Session,
  credentials: MailCredentials,
  capabilities: Capabilities,
): Promise<void> {
  const offered = new Set(capabilities.authMechanisms);
  const failed = (reply: Reply): Abort =>
    new Abort({ kind: "auth_failed", reason: "rejected", code: reply.code });

  const login = async (): Promise<void> => {
    let reply = await session.command("auth", "AUTH LOGIN");
    if (reply.code !== 334) {
      throw failed(reply);
    }
    reply = await session.command("auth", base64Utf8(credentials.username));
    if (reply.code !== 334) {
      throw failed(reply);
    }
    reply = await session.command("auth", base64Utf8(credentials.password));
    if (reply.code !== 235) {
      throw failed(reply);
    }
  };

  if (offered.has("PLAIN")) {
    const reply = await session.command(
      "auth",
      `AUTH PLAIN ${base64Utf8(`\u0000${credentials.username}\u0000${credentials.password}`)}`,
    );
    if (reply.code === 235) {
      return;
    }
    // 502 and 504 mean "that mechanism is not available", not "wrong password".
    if ((reply.code === 502 || reply.code === 504) && offered.has("LOGIN")) {
      await login();
      return;
    }
    throw failed(reply);
  }
  if (offered.has("LOGIN")) {
    await login();
    return;
  }
  throw new Abort({ kind: "auth_failed", reason: "not_offered", code: null });
}

async function converse(session: Session, input: SmtpSendInput, timeouts: SmtpTimeouts): Promise<void> {
  const { config } = input;
  await session.waitOpen();

  const banner = await session.readReply("banner", timeouts.stepMs);
  if (banner.code !== 220) {
    throw rejected("banner", banner);
  }
  let capabilities = await greet(session, input.clientName, "ehlo");

  // The one place credentials and mail are kept off a plaintext channel: with
  // `tls` the socket is TLS from the first byte, and with `starttls` every
  // path below either upgrades or throws before AUTH and MAIL FROM are sent.
  if (config.security === "starttls") {
    if (!capabilities.startTls) {
      throw new Abort({ kind: "tls_failed", reason: "starttls_not_offered", code: null });
    }
    const reply = await session.command("starttls", "STARTTLS");
    if (reply.code !== 220) {
      throw new Abort({ kind: "tls_failed", reason: "starttls_refused", code: reply.code });
    }
    // Bytes that arrived with the 220 would be read as if they came over TLS.
    if (session.hasEarlyBytes()) {
      throw new Abort({ kind: "protocol_error", step: "starttls", problem: "malformed_reply" });
    }
    session.upgrade();
    // What the server offered before TLS is not trusted: ask again.
    capabilities = await greet(session, input.clientName, "tls");
  }

  if (config.credentials !== null) {
    await authenticate(session, config.credentials, capabilities);
  }

  let reply = await session.command("mail_from", `MAIL FROM:<${input.envelopeFrom}>`);
  if (reply.code !== 250) {
    throw rejected("mail_from", reply);
  }
  reply = await session.command("rcpt_to", `RCPT TO:<${input.envelopeTo}>`);
  if (reply.code !== 250 && reply.code !== 251) {
    throw rejected("rcpt_to", reply);
  }
  reply = await session.command("data", "DATA");
  if (reply.code !== 354) {
    throw rejected("data", reply);
  }
  await session.write("data_end", `${dotStuff(input.data)}.\r\n`, timeouts.dataMs);
  reply = await session.readReply("data_end", timeouts.dataMs);
  if (!isPositive(reply.code)) {
    throw rejected("data_end", reply);
  }
}

/**
 * Runs one SMTP submission. Never throws and never awaits `close()`. The
 * returned result says which step failed and why, without carrying any
 * credential, address, or message text.
 */
export async function sendOverSmtp(input: SmtpSendInput, deps: SmtpDeps): Promise<SendResult> {
  const timeouts: SmtpTimeouts = { ...DEFAULT_SMTP_TIMEOUTS, ...deps.timeouts };
  const clock = deps.clock ?? Date.now;
  const budget = new Budget(timeouts.totalMs, clock);

  let socket: SmtpSocket;
  try {
    socket = deps.connect({
      host: input.config.host,
      port: input.config.port,
      security: input.config.security,
    });
  } catch {
    return { kind: "unreachable" };
  }
  let session: Session;
  try {
    session = new Session(socket, budget, timeouts);
  } catch {
    // The connection is open, so release it.
    closeWithoutWaiting(socket);
    return { kind: "unreachable" };
  }

  try {
    await converse(session, input, timeouts);
  } catch (error) {
    closeWithoutWaiting(session.current);
    if (error instanceof Abort) {
      return error.result;
    }
    return { kind: "protocol_error", step: "connect", problem: "connection_closed" };
  }

  // The message is accepted. QUIT is courtesy: nothing here can change the result.
  try {
    await session.command("data_end", "QUIT", QUIT_TIMEOUT_MS);
  } catch {
    // ignored
  }
  closeWithoutWaiting(session.current);
  return { kind: "sent", messageId: input.messageId };
}

function closeWithoutWaiting(socket: SmtpSocket): void {
  try {
    const closing = socket.close();
    if (closing !== undefined) {
      closing.catch(() => undefined);
    }
  } catch {
    // The socket is already gone.
  }
}
