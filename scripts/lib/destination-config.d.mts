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

/** A listed destination whose own settings are wrong: it alone does not upload. */
export interface RejectedDestination {
  id: string;
  problems: string[];
}

/**
 * `ok: true`: the usable destinations, and each rejected one with its own
 * problems. `ok: false`: problems that belong to no one destination, so none
 * uploads. `namedIds` are the listed IDs that can be named, in list order.
 */
export type ParsedDestinations =
  | { ok: true; settings: DestinationSettings; rejected: RejectedDestination[]; namedIds: string[] }
  | { ok: false; problems: string[]; namedIds: string[] };

export function parseDestinations(
  env: Record<string, string | undefined>,
  options: {
    forbiddenRoots?: readonly string[];
    realPath?: (target: string) => string;
    defaultResticImage: string;
    /** Read only this destination's settings (a restore or a drill), not the list or any other destination. */
    only?: string | null;
  },
): ParsedDestinations;

export function parseSystemdTimespan(text: string): number | null;

export function startTimeoutWarnings(input: {
  lockWaitMs?: number;
  unitTimeoutMs: number | null;
  localMs: number;
  imageMs: number;
  budgetsMs: readonly number[];
}): string[];

export function stopBoundMs(input: { graceSeconds: number; healthWaitMs: number; pingMs: number; postMs?: number }): number;

export function stopTimeoutWarnings(input: {
  unitTimeoutMs: number | null;
  graceSeconds: number;
  healthWaitMs: number;
  pingMs: number;
  postMs?: number;
}): string[];

export function checkSecretFileStats(
  stats: { isFile: boolean; isSymbolicLink: boolean; mode: number; uid: number },
  options: { uid: number },
): string | null;

export function parseCredentials(text: string): { entries: [string, string][]; problems: string[] };
