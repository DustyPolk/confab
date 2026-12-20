/**
 * Minimal Worker for the mail-module integration test. It contains only the
 * mail module, resolved from string bindings exactly as the app resolves
 * them, and sends one message per POST. The clock and the random token are
 * fixed so the test can assert the exact bytes.
 */
import { resolveMailConfig, type MailEnv } from "../../src/worker/mail/config";
import { createMailer } from "../../src/worker/mail/mailer";
import { workerdConnector } from "../../src/worker/mail/transport";
import type { OutboundMessage } from "../../src/worker/mail/types";

interface Env extends MailEnv {
  APP_URL?: string;
}

interface SendRequest {
  message: OutboundMessage;
  timeouts?: { connectMs?: number; stepMs?: number; dataMs?: number; totalMs?: number };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("mail worker ready");
    }
    const resolution = resolveMailConfig(env);
    if (!resolution.ok) {
      return Response.json({ configProblems: resolution.problems }, { status: 500 });
    }
    const body = (await request.json()) as SendRequest;
    const mailer = createMailer(resolution.config, {
      connect: workerdConnector,
      appOrigin: env.APP_URL ?? null,
      now: () => new Date("2026-12-19T12:00:00Z"),
      randomToken: () => "0123456789abcdef",
      timeouts: body.timeouts,
    });
    if (!mailer.enabled) {
      return Response.json({ enabled: false });
    }
    return Response.json(await mailer.send(body.message));
  },
} satisfies ExportedHandler<Env>;
