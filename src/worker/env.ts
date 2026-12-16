/**
 * Worker bindings. String bindings come from the env file passed to workerd
 * with `--env-file` (workerd does not read .env or .dev.vars on its own).
 * Static assets are only bound in the production-style config; Vite serves the
 * SPA in development.
 */
export interface Env {
  APP_URL?: string;
  ENVIRONMENT?: string;
  ASSETS?: Fetcher;
}

/** Name of the single Workspace Durable Object instance for this deployment. */
export const WORKSPACE_INSTANCE_NAME = "workspace";
