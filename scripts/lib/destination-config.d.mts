// Type declarations for scripts/lib/destination-config.mjs (pure destination settings).

export const DESTINATION_ID_PATTERN: RegExp;
export const CREDENTIAL_KEYS: readonly string[];

export type RepositorySpec =
  | { kind: "remote"; scheme: "s3" | "b2" | "azure" | "gs" | "rest"; value: string }
  | { kind: "local"; path: string };

export interface Destination {
  id: string;
  repository: RepositorySpec;
  passwordFile: string;
  credentialsFile: string | null;
  /** A gs: repository's service-account key (JSON), mounted read-only for GOOGLE_APPLICATION_CREDENTIALS. */
  googleCredentialsFile: string | null;
  options: readonly { key: string; value: string }[];
  keep: { daily: number; weekly: number; monthly: number };
  pruneWeekday: number;
  verifyPercent: number;
  /** The wall-clock time one upload attempt may take, every step included. */
  budgetMs: number;
}

export interface DestinationSettings {
  destinations: Destination[];
  resticImage: string;
}

export function isMountablePath(value: unknown): boolean;

export function parseRepository(
  raw: unknown,
  options?: { forbiddenRoots?: readonly string[]; realPath?: (target: string) => string },
): { spec: RepositorySpec; problem?: undefined } | { problem: string; spec?: undefined };

export function parsePingUrl(raw: string | undefined): { ok: true; url: string | null } | { ok: false; problem: string };

export function parseDestinations(
  env: Record<string, string | undefined>,
  options: { forbiddenRoots?: readonly string[]; realPath?: (target: string) => string; defaultResticImage: string },
): { ok: true; settings: DestinationSettings } | { ok: false; problems: string[] };

export function checkSecretFileStats(
  stats: { isFile: boolean; isSymbolicLink: boolean; mode: number; uid: number },
  options: { uid: number },
): string | null;

export function parseCredentials(text: string): { entries: [string, string][]; problems: string[] };
