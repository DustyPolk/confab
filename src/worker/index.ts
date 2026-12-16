import { handleRequest } from "./app";
import type { Env } from "./env";

export { Workspace } from "./workspace";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
