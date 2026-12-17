// Type declarations for scripts/lib/compose.mjs, used by the TypeScript unit
// tests. The runtime implementation is plain ESM so the host-side scripts run
// directly with Node without a build step.

export interface ComposeValidationOptions {
  mode?: "raw" | "rendered";
  expectedWorkerdImage?: string;
  expectedCaddyImage?: string | null;
  expectedEnvFile?: string | readonly string[];
  expectedCaddyfile?: string | readonly string[];
}

export interface ComposeValidationResult {
  ok: boolean;
  problems: string[];
}

export interface ComposeYamlValidationResult extends ComposeValidationResult {
  parsed: Record<string, unknown> | null;
}

export function parseComposeYaml(text: string): Record<string, unknown>;
export function validateComposeConfig(
  compose: unknown,
  options?: ComposeValidationOptions,
): ComposeValidationResult;
export function validateComposeYaml(
  yamlText: string,
  options?: ComposeValidationOptions,
): ComposeYamlValidationResult;
