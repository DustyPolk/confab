import net from "node:net";
import tls from "node:tls";

export interface SmtpCommandRecord {
  readonly line: string;
  readonly tls: boolean;
}

export interface SmtpMessageRecord {
  readonly from: string;
  readonly to: string[];
  /** The message as sent, with dot-stuffing removed. */
  readonly data: string;
  readonly tls: boolean;
  /** The username that authenticated, or null. */
  readonly authenticatedAs: string | null;
}

export interface FakeSmtpServerOptions {
  readonly key: string;
  readonly cert: string;
  readonly username?: string;
  readonly password?: string;
}

export interface StartedFakeSmtpServer {
  /** Port speaking plaintext SMTP that offers STARTTLS. */
  readonly starttlsPort: number;
  /** Port speaking SMTP inside TLS from the first byte. */
  readonly tlsPort: number;
  /**
   * Port that offers STARTTLS, answers it with 220, and then never starts TLS:
   * it writes plaintext SMTP bytes where a TLS handshake belongs, and keeps
   * recording any plaintext command a client sends back.
   */
  readonly injectPort: number;
  /** Port that accepts connections and never says a word. */
  readonly silentPort: number;
  readonly commands: SmtpCommandRecord[];
  readonly messages: SmtpMessageRecord[];
  stop(): Promise<void>;
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // No host: listen on every interface so both IPv4 and IPv6 "localhost" work.
    server.listen(0, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("fake SMTP server has no address"));
        return;
      }
      resolve(address.port);
    });
  });
}

/**
 * A small real SMTP submission server for black-box tests: STARTTLS on one
 * port, implicit TLS on another, AUTH PLAIN, and a record of every command and
 * message. Not a general SMTP server.
 */
export async function startFakeSmtpServer(options: FakeSmtpServerOptions): Promise<StartedFakeSmtpServer> {
  const commands: SmtpCommandRecord[] = [];
  const messages: SmtpMessageRecord[] = [];
  const sockets = new Set<net.Socket>();
  const expectedUser = options.username ?? "mailer";
  const expectedPassword = options.password ?? "correct-horse";

  const serve = (initial: net.Socket, startSecure: boolean, injectInsteadOfTls = false): void => {
    sockets.add(initial);
    initial.on("close", () => sockets.delete(initial));
    initial.on("error", () => undefined);
    let socket: net.Socket = initial;
    let secure = startSecure;
    let buffer = Buffer.alloc(0);
    let inData = false;
    let from = "";
    let to: string[] = [];
    let authenticatedAs: string | null = null;
    const send = (text: string): void => {
      socket.write(`${text}\r\n`);
    };
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) {
            return;
          }
          const body = buffer.subarray(0, end + 2).toString("utf8");
          buffer = buffer.subarray(end + 5);
          inData = false;
          messages.push({
            from,
            to,
            data: body.replace(/(^|\r\n)\./g, "$1"),
            tls: secure,
            authenticatedAs,
          });
          send("250 2.0.0 queued");
          continue;
        }
        const newline = buffer.indexOf("\r\n");
        if (newline === -1) {
          return;
        }
        const line = buffer.subarray(0, newline).toString("latin1");
        buffer = buffer.subarray(newline + 2);
        commands.push({ line: line.startsWith("AUTH ") ? "AUTH <redacted>" : line, tls: secure });
        const verb = line.split(" ")[0]?.toUpperCase();
        if (verb === "EHLO") {
          send("250-fake.test greets you");
          if (!secure) {
            send("250-STARTTLS");
          } else {
            send("250-AUTH PLAIN LOGIN");
          }
          send("250 8BITMIME");
        } else if (verb === "STARTTLS" && !secure && injectInsteadOfTls) {
          send("220 2.0.0 ready to start TLS");
          // Plaintext where the client expects a TLS handshake. A client that reads this as SMTP
          // would carry on without TLS and send credentials in the clear.
          setTimeout(() => {
            socket.write("250-fake.test greets you\r\n250 AUTH PLAIN LOGIN\r\n");
          }, 50);
        } else if (verb === "STARTTLS" && !secure) {
          send("220 2.0.0 ready to start TLS");
          socket.removeListener("data", onData);
          const upgraded = new tls.TLSSocket(socket, { isServer: true, key: options.key, cert: options.cert });
          upgraded.on("error", () => undefined);
          upgraded.on("data", onData);
          socket = upgraded;
          secure = true;
          buffer = Buffer.alloc(0);
          return;
        } else if (verb === "AUTH") {
          const [, mechanism, payload] = line.split(" ");
          const [, user, password] = Buffer.from(payload ?? "", "base64").toString("utf8").split("\u0000");
          const ok = secure && mechanism === "PLAIN" && user === expectedUser && password === expectedPassword;
          authenticatedAs = ok ? (user ?? null) : null;
          send(ok ? "235 2.7.0 authenticated" : "535 5.7.8 authentication failed");
        } else if (verb === "MAIL") {
          from = line.slice("MAIL FROM:".length);
          to = [];
          send(authenticatedAs === null ? "530 5.7.0 authentication required" : "250 2.1.0 ok");
        } else if (verb === "RCPT") {
          to.push(line.slice("RCPT TO:".length));
          send("250 2.1.5 ok");
        } else if (verb === "DATA") {
          inData = true;
          send("354 end data with <CRLF>.<CRLF>");
        } else if (verb === "QUIT") {
          send("221 2.0.0 bye");
          socket.end();
          return;
        } else {
          send("502 5.5.2 command not recognized");
        }
      }
    };
    socket.on("data", onData);
    send("220 fake.test ESMTP ready");
  };

  const starttlsServer = net.createServer((socket) => serve(socket, false));
  const injectServer = net.createServer((socket) => serve(socket, false, true));
  const tlsServer = tls.createServer({ key: options.key, cert: options.cert }, (socket) => serve(socket, true));
  tlsServer.on("tlsClientError", () => undefined);
  const silentServer = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  });

  const [starttlsPort, injectPort, tlsPort, silentPort] = await Promise.all([
    listen(starttlsServer),
    listen(injectServer),
    listen(tlsServer),
    listen(silentServer),
  ]);

  return {
    starttlsPort,
    injectPort,
    tlsPort,
    silentPort,
    commands,
    messages,
    stop: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await Promise.all(
        [starttlsServer, injectServer, tlsServer, silentServer].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
    },
  };
}
