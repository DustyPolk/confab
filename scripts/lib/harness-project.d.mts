// Type declarations for scripts/lib/harness-project.mjs, used by the
// TypeScript unit tests.

export function createHarnessProject(options: {
  sourceRoot: string;
  projectDir: string;
  projectName: string;
  files: readonly string[];
  envFile: string;
}): { projectDir: string; composeFile: string };

export function scrubComposeEnvironment(env?: Record<string, string | undefined>): string[];
