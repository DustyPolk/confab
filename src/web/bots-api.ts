/** HTTP client for managing bots: the Member's own, and everyone's for an Admin. */
import type {
  BotKeyResponse,
  BotListResponse,
  BotReads,
  BotResponse,
  StopBotResponse,
} from "../shared/bots";
import { requestJson } from "./api";

/** What making a bot or a key takes. The code only when two-factor sign-in is on. */
export interface BotProof {
  password: string;
  code?: string;
}

const botPath = (botId: string): string => `/api/bots/${encodeURIComponent(botId)}`;

export function fetchBots(signal?: AbortSignal): Promise<BotListResponse> {
  return requestJson("/api/bots", { method: "GET", signal });
}

export function createBot(
  input: { displayName: string; handle: string } & BotProof,
): Promise<BotKeyResponse> {
  return requestJson("/api/bots", { method: "POST", body: JSON.stringify(input) });
}

export function createBotKey(botId: string, proof: BotProof): Promise<BotKeyResponse> {
  return requestJson(`${botPath(botId)}/key`, { method: "POST", body: JSON.stringify(proof) });
}

export function setBotReads(botId: string, reads: BotReads): Promise<BotResponse> {
  return requestJson(botPath(botId), { method: "PATCH", body: JSON.stringify({ reads }) });
}

export function stopBot(botId: string): Promise<StopBotResponse> {
  return requestJson(botPath(botId), { method: "DELETE" });
}

export function fetchAdminBots(signal?: AbortSignal): Promise<BotListResponse> {
  return requestJson("/api/admin/bots", { method: "GET", signal });
}

export function stopBotAsAdmin(botId: string): Promise<StopBotResponse> {
  return requestJson(`/api/admin/bots/${encodeURIComponent(botId)}`, { method: "DELETE" });
}
