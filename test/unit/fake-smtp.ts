/**
 * In-memory SMTP server for unit tests. It speaks over the same
 * `SmtpSocket` interface the client uses, so the whole conversation runs with
 * no network. Behaviour is scripted per step through `actions`.
 */
import type { SmtpConnector, SmtpSocket } from "../../src/worker/mail/smtp";

export type FakeAction =
  /** Reply text, one SMTP line per `\n`. CRLF is added. */
  | string
  /** Bytes written exactly as given. */
  | { readonly raw: string }
  /** Say nothing and never answer. */
  | "stall"
  /** Close the connection without answering. */
  | "drop";

export type FakeStep =
  | "banner"
  | "ehlo"
  | "ehlo_tls"
  | "starttls"
  | "auth"
  | "auth_login_user"
  | "auth_login_pass"
  | "mail"
  | "rcpt"
  | "data"
  | "data_end"
  | "quit";

export interface FakeSmtpOptions {
  /** Connect with implicit TLS (port 465 style). */
  readonly implicitTls?: boolean;
  /** Advertise STARTTLS in the plaintext EHLO reply. Default true. */
  readonly offerStarttls?: boolean;
  /** Mechanisms advertised after TLS. Default PLAIN and LOGIN. */
  readonly authMechanisms?: readonly string[];
  readonly username?: string;
  readonly password?: string;
  /** Make the TLS handshake fail after the server says 220. */
  readonly tlsHandshakeFails?: boolean;
  /** Wait this long before every reply. */
  readonly delayMs?: number;
  readonly actions?: Partial<Record<FakeStep, FakeAction>>;
  /** How `connect()` behaves. Default `ok`. */
  readonly connect?: "ok" | "refuse" | "hang" | "throw";
}

export interface ReceivedMessage {
  readonly from: string;
  readonly to: string[];
  /** The message exactly as sent, with dot-stuffing removed. */
  readonly data: string;
  readonly tls: boolean;
}

export interface ReceivedCommand {
  readonly line: string;
  readonly tls: boolean;
}

class ServerGone extends Error {}

interface Pipe {
  readonly clientReadable: ReadableStream<Uint8Array>;
  readonly clientWritable: WritableStream<Uint8Array>;
  readonly serverReader: ReadableStreamDefaultReader<Uint8Array>;
  readonly serverWriter: WritableStreamDefaultWriter<Uint8Array>;
}

function createPipe(): Pipe {
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  return {
    clientReadable: toClient.readable,
    clientWritable: toServer.writable,
    serverReader: toServer.readable.getReader(),
    serverWriter: toClient.writable.getWriter(),
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const never = (): Promise<never> => new Promise<never>(() => undefined);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class FakeSmtpServer {
  readonly commands: ReceivedCommand[] = [];
  readonly messages: ReceivedMessage[] = [];
  /** Number of sockets the client closed. */
  closes = 0;
  tls: boolean;
  starttlsCalls = 0;

  private pipe: Pipe = createPipe();
  private pending = "";
  private upgradeRequested: (() => void) | null = null;
  private authStage: "none" | "login_user" | "login_pass" = "none";
  private loginUser = "";
  private mailFrom = "";
  private rcpt: string[] = [];

  constructor(private readonly options: FakeSmtpOptions = {}) {
    this.tls = options.implicitTls === true;
  }

  /** The `SmtpConnector` to give the client. */
  readonly connector: SmtpConnector = () => {
    const mode = this.options.connect ?? "ok";
    if (mode === "throw") {
      throw new Error("connect() threw");
    }
    if (mode === "refuse") {
      return this.socketFor(createPipe(), Promise.reject(new Error("proxy request failed, cannot connect to the specified address")));
    }
    if (mode === "hang") {
      return this.socketFor(createPipe(), never(), true);
    }
    void this.run();
    return this.socketFor(this.pipe, Promise.resolve({}));
  };

  private socketFor(pipe: Pipe, opened: Promise<unknown>, hangOnClose = false): SmtpSocket {
    opened.catch(() => undefined);
    return {
      readable: pipe.clientReadable,
      writable: pipe.clientWritable,
      opened,
      startTls: () => {
        this.starttlsCalls += 1;
        const next = createPipe();
        this.pipe = next;
        this.upgradeRequested?.();
        return this.socketFor(next, Promise.resolve({}));
      },
      close: () => {
        this.closes += 1;
        return hangOnClose ? never() : Promise.resolve();
      },
    };
  }

  private action(step: FakeStep, fallback: string): FakeAction {
    return this.options.actions?.[step] ?? fallback;
  }

  private async emit(step: FakeStep, fallback: string): Promise<void> {
    const action = this.action(step, fallback);
    if (this.options.delayMs !== undefined) {
      await sleep(this.options.delayMs);
    }
    if (action === "stall") {
      await never();
    }
    if (action === "drop") {
      await this.pipe.serverWriter.close().catch(() => undefined);
      throw new ServerGone();
    }
    const text = typeof action === "string" ? `${action.split("\n").join("\r\n")}\r\n` : action.raw;
    await this.pipe.serverWriter.write(encoder.encode(text));
  }

  private async readUntil(terminator: string): Promise<string | null> {
    for (;;) {
      const index = this.pending.indexOf(terminator);
      if (index !== -1) {
        const chunk = this.pending.slice(0, index);
        this.pending = this.pending.slice(index + terminator.length);
        return chunk;
      }
      const result = await this.pipe.serverReader.read();
      if (result.done) {
        return null;
      }
      this.pending += decoder.decode(result.value, { stream: true });
    }
  }

  private ehloReply(tls: boolean): string {
    const lines = ["250-fake.test greets you", "250-8BITMIME", "250-SIZE 10485760"];
    if (!tls && this.options.offerStarttls !== false && !this.options.implicitTls) {
      lines.push("250-STARTTLS");
    }
    const mechanisms = this.options.authMechanisms ?? ["PLAIN", "LOGIN"];
    if (mechanisms.length > 0 && (tls || this.options.offerStarttls === false)) {
      lines.push(`250-AUTH ${mechanisms.join(" ")}`);
    }
    lines.push("250 PIPELINING");
    return lines.join("\n");
  }

  private async run(): Promise<void> {
    try {
      await this.emit("banner", "220 fake.test ESMTP ready");
      for (;;) {
        const line = await this.readUntil("\r\n");
        if (line === null) {
          return;
        }
        this.commands.push({ line, tls: this.tls });
        await this.handle(line);
      }
    } catch (error) {
      if (!(error instanceof ServerGone)) {
        // The client went away or the stream was aborted; nothing more to do.
      }
    }
  }

  private expectedCredentials(): { user: string; pass: string } {
    return { user: this.options.username ?? "user", pass: this.options.password ?? "pass" };
  }

  private async handle(line: string): Promise<void> {
    if (this.authStage === "login_user") {
      this.loginUser = Buffer.from(line, "base64").toString("utf8");
      this.authStage = "login_pass";
      await this.emit("auth_login_pass", "334 UGFzc3dvcmQ6");
      return;
    }
    if (this.authStage === "login_pass") {
      const pass = Buffer.from(line, "base64").toString("utf8");
      this.authStage = "none";
      const { user, pass: expected } = this.expectedCredentials();
      const ok = this.loginUser === user && pass === expected;
      await this.emit("auth", ok ? "235 2.7.0 ok" : "535 5.7.8 bad credentials");
      return;
    }
    const verb = line.split(" ")[0]?.toUpperCase() ?? "";
    switch (verb) {
      case "EHLO":
        await this.emit(this.tls && this.starttlsCalls > 0 ? "ehlo_tls" : "ehlo", this.ehloReply(this.tls));
        return;
      case "STARTTLS": {
        const upgraded = new Promise<void>((resolve) => {
          this.upgradeRequested = resolve;
        });
        await this.emit("starttls", "220 2.0.0 ready to start TLS");
        const action = this.action("starttls", "220");
        if (typeof action === "string" && !action.startsWith("220")) {
          this.upgradeRequested = null;
          return;
        }
        await upgraded;
        if (this.options.tlsHandshakeFails === true) {
          const failure = new Error("internal error; reference = deadbeef");
          await this.pipe.serverWriter.abort(failure);
          await this.pipe.serverReader.cancel(failure);
          throw new ServerGone();
        }
        this.pending = "";
        this.tls = true;
        return;
      }
      case "AUTH": {
        const [, mechanism, payload] = line.split(" ");
        if (mechanism?.toUpperCase() === "PLAIN") {
          const [, user, pass] = Buffer.from(payload ?? "", "base64").toString("utf8").split("\u0000");
          const expected = this.expectedCredentials();
          const ok = user === expected.user && pass === expected.pass;
          await this.emit("auth", ok ? "235 2.7.0 ok" : "535 5.7.8 bad credentials");
        } else if (mechanism?.toUpperCase() === "LOGIN") {
          this.authStage = "login_user";
          await this.emit("auth_login_user", "334 VXNlcm5hbWU6");
        } else {
          await this.emit("auth", "504 5.5.4 unrecognized mechanism");
        }
        return;
      }
      case "MAIL":
        this.mailFrom = line.slice("MAIL FROM:".length);
        this.rcpt = [];
        await this.emit("mail", "250 2.1.0 ok");
        return;
      case "RCPT":
        this.rcpt.push(line.slice("RCPT TO:".length));
        await this.emit("rcpt", "250 2.1.5 ok");
        return;
      case "DATA": {
        await this.emit("data", "354 end with <CRLF>.<CRLF>");
        const action = this.action("data", "354");
        if (typeof action === "string" && !action.startsWith("354")) {
          return;
        }
        const body = await this.readUntil("\r\n.\r\n");
        if (body === null) {
          return;
        }
        const data = `${body}\r\n`.replace(/(^|\r\n)\.\./g, "$1.");
        this.messages.push({ from: this.mailFrom, to: this.rcpt, data, tls: this.tls });
        await this.emit("data_end", "250 2.0.0 queued");
        return;
      }
      case "QUIT":
        await this.emit("quit", "221 2.0.0 bye");
        return;
      default:
        await this.pipe.serverWriter.write(encoder.encode("502 5.5.2 command not recognized\r\n"));
    }
  }
}
