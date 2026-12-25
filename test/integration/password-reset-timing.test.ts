import { describeResetRequestTiming } from "./password-reset-timing";

describeResetRequestTiming({
  label: "a healthy mail server",
  env: (fixtures) => fixtures.env(),
  sendResult: "sent",
});
