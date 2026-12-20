import { handleRequest } from "./app";
import type { Env } from "./env";
import { withStrictTransportSecurity } from "./http-security";
import { withRequestLogging } from "./logging";
import { errorResponse } from "./router";
import { hasInvalidMailConfiguration } from "./mail/resolution";

export { Workspace } from "./workspace";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const response = await withRequestLogging(request, async () => {
      if (hasInvalidMailConfiguration(env)) {
        // No details: the logs name the settings, a browser and a probe only need to know it is not ready.
        return errorResponse(503, "configuration_error", "The server is not configured correctly.");
      }
      return await handleRequest(request, env, ctx);
    });
    return withStrictTransportSecurity(response, env);
  },
} satisfies ExportedHandler<Env>;
