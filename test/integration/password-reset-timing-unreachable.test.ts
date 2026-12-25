import { describeResetRequestTiming } from "./password-reset-timing";

describeResetRequestTiming({
  label: "a mail server that refuses the connection",
  env: (fixtures) => fixtures.env(1),
  sendResult: "unreachable",
});
