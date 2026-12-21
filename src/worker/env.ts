import type { ConfigEnv } from "./config";

/**
 * Worker bindings. String bindings come from the env file passed to workerd
 * with `--env-file` (workerd does not read .env or .dev.vars on its own).
 * Static assets are only bound in the production-style config; Vite serves the
 * SPA in development.
 */
export interface Env extends ConfigEnv {
  /**
   * Local R2 bucket binding for Attachment and Avatar bytes. Object keys are
   * opaque random IDs, never filenames; metadata lives in the Workspace DO's
   * SQLite database. Typed without `delete`: only the maintenance sweep
   * deletes, through `deleteQueuedObjectKeys` (see `FilesBucket` in
   * `storage/attachments.ts`).
   */
  FILES: Omit<R2Bucket, "delete">;
  ASSETS?: Fetcher;
}

/** Typecheck fails here if `delete` comes back on the binding's type. */
type MustBeTrue<T extends true> = T;
export type FilesBindingHasNoDelete = MustBeTrue<"delete" extends keyof Env["FILES"] ? false : true>;

/** Name of the single Workspace Durable Object instance for this deployment. */
export const WORKSPACE_INSTANCE_NAME = "workspace";
