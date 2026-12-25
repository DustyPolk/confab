import { describeResetRequestTiming } from "./password-reset-timing";

describeResetRequestTiming({
  label: "a mail server that rejects the login",
  env: (fixtures) => fixtures.env(undefined, { SMTP_PASSWORD: "not-the-password" }),
  sendResult: "auth_failed",
});
