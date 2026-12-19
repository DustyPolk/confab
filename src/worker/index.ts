import { handleRequest } from "./app";
import type { Env } from "./env";
import { withStrictTransportSecurity } from "./http-security";
import { withRequestLogging } from "./logging";
import { assertMailConfiguration } from "./mail";

export { Workspace } from "./workspace";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const response = await withRequestLogging(request, () => {
      assertMailConfiguration(env);
      return handleRequest(request, env, ctx);
    });
    return withStrictTransportSecurity(response, env);
  },
} satisfies ExportedHandler<Env>;
