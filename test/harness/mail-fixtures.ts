import { startFakeSmtpServer, type StartedFakeSmtpServer } from "./fake-smtp-server";
import { createTestPki, type TestPki } from "./test-pki";

export const SMTP_USERNAME = "mailer-account";
export const SMTP_PASSWORD = "p4ss-w0rd-unlikely-to-collide";
export const MAIL_FROM = "Confab <noreply@confab.test>";

/** A throwaway CA and a fake SMTP submission server that trusts it. */
export interface MailFixtures {
  readonly pki: TestPki;
  readonly smtp: StartedFakeSmtpServer;
  /** App `env` settings that point an app at one fake server port. */
  env(port?: number, overrides?: Record<string, string>): Record<string, string>;
  stop(): Promise<void>;
}

export async function startMailFixtures(): Promise<MailFixtures> {
  const pki = await createTestPki();
  const smtp = await startFakeSmtpServer({
    key: pki.leafKey,
    cert: pki.leafCert,
    username: SMTP_USERNAME,
    password: SMTP_PASSWORD,
  });
  return {
    pki,
    smtp,
    env: (port = smtp.starttlsPort, overrides = {}) => ({
      SMTP_HOST: "localhost",
      SMTP_PORT: String(port),
      SMTP_SECURITY: "starttls",
      SMTP_USERNAME,
      SMTP_PASSWORD,
      MAIL_FROM,
      ...overrides,
    }),
    stop: async () => {
      await smtp.stop();
      await pki.remove();
    },
  };
}
