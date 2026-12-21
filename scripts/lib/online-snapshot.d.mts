import type { DataManifest, DataMount } from "./ops.mjs";

export type OnlineMode = "online" | "quiesced";
export interface OnlineSettings {
  mode: OnlineMode;
  fallback: "quiesced" | "fail";
  budgetSeconds: number;
  helperImage: string;
}

export const HELPER_SCRIPT: string;
export const DATA_OWNER: { readonly uid: 65532; readonly gid: 65532 };
export const DEFAULT_ONLINE_BUDGET_SECONDS: number;

export function parseOnlineSettings(
  env: Record<string, string | undefined>,
  options?: { modeOption?: string | null },
): { settings: OnlineSettings; problems: string[] };

export function planCapture(input: {
  mode: OnlineMode;
  workerdRunning: boolean;
  restoreState: string;
}): { online: true } | { online: false; code: string | null; reason: string };

export function fallbackDecision(input: { fallback: "quiesced" | "fail"; code: string | undefined; interrupted: boolean }): "quiesced" | "fail" | "interrupted";

export interface WorkerdIdentity {
  id: string;
  startedAt: string;
  restartCount: number;
  running: boolean;
}
export function workerdIdentity(info: unknown): WorkerdIdentity;
export function workerdChange(before: WorkerdIdentity, after: WorkerdIdentity): string | null;

export function helperDockerArgs(input: {
  name: string;
  dataMount: DataMount;
  sqliteDir: string;
  outDir: string;
  helperImage: string;
  helperScript?: string;
  config: unknown;
}): string[];

export function runHelperContainer(input: {
  args: string[];
  name: string;
  timeoutMs: number;
  signal?: AbortSignal | null;
  input?: string | null;
  spawnProcess?: (command: string, args: string[], options: unknown) => any;
  removeContainerNamed?: (name: string) => void;
}): Promise<{ exitCode: number | null; stdout: string; stderr: string; stoppedBy: "timeout" | "signal" | "output_limit" | null }>;

export type HelperVerdict = { ok: true; report: any } | { ok: false; code: string; message: string };
export function interpretHelperResult(input: { exitCode: number | null; stdout: string; stderr?: string; stoppedBy: string | null }): HelperVerdict;
export function captureFromReport(report: any): any;
export function stagingProblems(input: { report: any; dataManifest: any; workerLayout: { sqliteDir: string; r2Dir: string } }): string[];
/** Judges the staging tree and capture inside the online attempt; returns the data manifest or throws online_check_failed. */
export function checkOnlineStaging(input: { report: any; capture: any; dataDir: string; workerLayout: { name: string; durableObjectClass: string; sqliteDir: string; r2Dir: string; r2Binding: string } }): DataManifest;

export function captureOnline(input: {
  chownImage: string;
  settings: OnlineSettings;
  workerLayout: { sqliteDir: string; r2Dir: string; r2Bucket: string };
  workerdContainerId: string;
  dataMount: DataMount;
  dataDir: string;
  signal: AbortSignal | null;
  logger: { info(message: string): void; warn(message: string): void; error(message: string): void };
  spawnProcess?: unknown;
  inspect?: (id: string) => unknown;
  now?: () => number;
}): Promise<{ capture: any; dataManifest: DataManifest }>;

export function onlinePhaseLimitMs(settings: OnlineSettings): number;
