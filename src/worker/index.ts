import { handleRequest } from "./app";
import type { Env } from "./env";
import { withRequestLogging } from "./logging";

export { Workspace } from "./workspace";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return withRequestLogging(request, () => handleRequest(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
