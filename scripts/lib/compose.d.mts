// Type declarations for scripts/lib/compose.mjs, used by the TypeScript unit
// tests. The runtime implementation is plain ESM so the host-side scripts run
// directly with Node without a build step.

export interface ComposeValidationOptions {
  mode?: "raw" | "rendered";
  expectedWorkerdImage?: string;
  expectedCaddyImage?: string | null;
  expectedEnvFile?: string | readonly string[];
  expectedCaddyfile?: string | readonly string[];
  /** Rendered mode: the env file names compose.email.yaml, so workerd must be on the egress network. */
  emailOverride?: boolean;
  /** The Compose project the scripts act on; the top-level `name:` must equal it. */
  expectedProjectName?: string;
}

export interface ComposeValidationResult {
  ok: boolean;
  problems: string[];
}

export interface ComposeYamlValidationResult extends ComposeValidationResult {
  parsed: Record<string, unknown> | null;
}

export function parseComposeYaml(text: string): Record<string, unknown>;
/** False for a compose.yaml from before the containers had limits and Caddy ran without root. */
export function hasContainerLimits(compose: unknown): boolean;
export function validateComposeConfig(
  compose: unknown,
  options?: ComposeValidationOptions,
): ComposeValidationResult;
export function validateComposeYaml(
  yamlText: string,
  options?: ComposeValidationOptions,
): ComposeYamlValidationResult;

export interface EnvFileComposeValidationResult extends ComposeValidationResult {
  emailOverride: boolean;
}

export function validateEnvFileForCompose(
  envText: string,
  options: { envFile: string },
): EnvFileComposeValidationResult;

export function validateSnapshotForRestore(options: {
  composeYaml: string;
  envText: string;
  envFile: string;
  rendered: unknown;
  workerdImage: string;
  caddyImage: string | null;
  projectName: string;
}): string[];
