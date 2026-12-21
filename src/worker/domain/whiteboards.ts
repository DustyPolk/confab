/**
 * Channel Whiteboards against the Workspace DO database.
 *
 * Callers run these functions inside one DO `transactionSync`. Rules enforced:
 * - Channel membership is the only access boundary, for reads and writes
 *   (ADR-0003). An unknown Whiteboard and one in a private Channel the caller
 *   cannot see are indistinguishable (`not_found`).
 * - Any Channel member can create, rename, and draw on Whiteboards. Deleting a
 *   whole one follows `canDeleteFromChannel`.
 * - Elements are stored one per row, so Members drawing different shapes never
 *   overwrite each other. Two edits of one element settle by `supersedes`.
 * - A deleted element stays as a marker for a day, so that open editors learn
 *   about it. An editor that was away reloads the whole Whiteboard instead.
 */
import {
  MAX_WHITEBOARDS_PER_CHANNEL,
  MAX_WHITEBOARD_ELEMENTS,
  MAX_WHITEBOARD_SIZE,
  supersedes,
  type Whiteboard,
} from "../../shared/whiteboards";
import type { RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import {
  admitWrite,
  canDeleteFromChannel,
  checkChannelAccess,
  toPerson,
  type AccessFailure,
  type RateLimited,
} from "./channel-content";
import { whiteboardWriteRateLimitBucket } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/** How long a deleted element is kept as a marker for open editors. */
export const DELETED_ELEMENT_RETENTION_MS = 24 * 60 * 60 * 1_000;

type WhiteboardRow = {
  id: string;
  conversation_id: string;
  name: string;
  created_at: string;
  updated_at: string;
  version: number;
  creator_id: string;
  creator_handle: string;
  creator_display_name: string;
  creator_avatar_id: string | null;
};

const WHITEBOARD_SELECT = `SELECT
    w.id, w.conversation_id, w.name, w.created_at, w.updated_at, w.version,
    u.id AS creator_id,
    u.handle AS creator_handle,
    u.display_name AS creator_display_name,
    u.avatar_id AS creator_avatar_id
  FROM whiteboards w
  JOIN users u ON u.id = w.created_by`;

function toWhiteboard(row: WhiteboardRow): Whiteboard {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    name: row.name,
    createdBy: toPerson(
      row.creator_id,
      row.creator_handle,
      row.creator_display_name,
      row.creator_avatar_id,
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: Number(row.version),
  };
}

function findWhiteboard(sql: DomainSqlStorage, whiteboardId: string): Whiteboard | null {
  const row = sql
    .exec<WhiteboardRow>(`${WHITEBOARD_SELECT} WHERE w.id = ?`, whiteboardId)
    .toArray()[0];
  return row === undefined ? null : toWhiteboard(row);
}

function readWhiteboard(sql: DomainSqlStorage, whiteboardId: string): Whiteboard {
  const whiteboard = findWhiteboard(sql, whiteboardId);
  if (whiteboard === null) {
    throw new Error("Whiteboard write did not leave a readable Whiteboard.");
  }
  return whiteboard;
}

export interface ListWhiteboardsInput {
  actingUserId: string;
  conversationId: string;
}

export type ListWhiteboardsResult =
  | { status: "ok"; whiteboards: Whiteboard[] }
  | AccessFailure;

export function listWhiteboards(
  sql: DomainSqlStorage,
  input: ListWhiteboardsInput,
): ListWhiteboardsResult {
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const rows = sql
    .exec<WhiteboardRow>(
      `${WHITEBOARD_SELECT} WHERE w.conversation_id = ? ORDER BY w.created_at, w.id`,
      input.conversationId,
    )
    .toArray();
  return { status: "ok", whiteboards: rows.map(toWhiteboard) };
}

export interface CreateWhiteboardInput {
  actingUserId: string;
  conversationId: string;
  whiteboardId: string;
  name: string;
}

export type CreateWhiteboardResult =
  | { status: "ok"; whiteboard: Whiteboard }
  | { status: "limit_reached" }
  | AccessFailure
  | RateLimited;

export function createWhiteboard(
  sql: DomainSqlStorage,
  input: CreateWhiteboardInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): CreateWhiteboardResult {
  const refused = admitWrite(
    sql,
    input.actingUserId,
    whiteboardWriteRateLimitBucket,
    rateLimit,
    nowMs,
  );
  if (refused !== null) {
    return refused;
  }
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const { count } = sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM whiteboards WHERE conversation_id = ?",
      input.conversationId,
    )
    .one();
  if (Number(count) >= MAX_WHITEBOARDS_PER_CHANNEL) {
    return { status: "limit_reached" };
  }
  const now = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO whiteboards (
       id, conversation_id, name, created_by, created_at, updated_at, version,
       element_count, size
     ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0)`,
    input.whiteboardId,
    input.conversationId,
    input.name,
    input.actingUserId,
    now,
    now,
  );
  return { status: "ok", whiteboard: readWhiteboard(sql, input.whiteboardId) };
}

export interface WhiteboardRefInput {
  actingUserId: string;
  whiteboardId: string;
}

type OpenWhiteboard =
  | { status: "ok"; whiteboard: Whiteboard; visibility: "public" | "private" }
  | AccessFailure;

function openWhiteboard(sql: DomainSqlStorage, input: WhiteboardRefInput): OpenWhiteboard {
  const whiteboard = findWhiteboard(sql, input.whiteboardId);
  if (whiteboard === null) {
    return { status: "not_found" };
  }
  const access = checkChannelAccess(sql, whiteboard.conversationId, input.actingUserId);
  return access.status === "allowed"
    ? { status: "ok", whiteboard, visibility: access.visibility }
    : access;
}

function admitToWhiteboard(
  sql: DomainSqlStorage,
  input: WhiteboardRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): OpenWhiteboard | RateLimited {
  return (
    admitWrite(sql, input.actingUserId, whiteboardWriteRateLimitBucket, rateLimit, nowMs) ??
    openWhiteboard(sql, input)
  );
}

export interface GetWhiteboardInput extends WhiteboardRefInput {
  /** Return only what changed after this version, deleted elements included. */
  since: number | null;
}

export type GetWhiteboardResult =
  | {
      status: "ok";
      whiteboard: Whiteboard;
      /** One JSON document per element. */
      elements: string[];
    }
  | AccessFailure;

export function getWhiteboard(
  sql: DomainSqlStorage,
  input: GetWhiteboardInput,
): GetWhiteboardResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const open = openWhiteboard(sql, input);
  if (open.status !== "ok") {
    return open;
  }
  const rows =
    input.since === null
      ? sql.exec<{ json: string }>(
          "SELECT json FROM whiteboard_elements WHERE whiteboard_id = ? AND deleted_at IS NULL",
          input.whiteboardId,
        )
      : sql.exec<{ json: string }>(
          "SELECT json FROM whiteboard_elements WHERE whiteboard_id = ? AND revision > ?",
          input.whiteboardId,
          input.since,
        );
  return {
    status: "ok",
    whiteboard: open.whiteboard,
    elements: rows.toArray().map((row) => row.json),
  };
}

export interface RenameWhiteboardInput extends WhiteboardRefInput {
  name: string;
}

export type RenameWhiteboardResult =
  | { status: "ok"; whiteboard: Whiteboard }
  | AccessFailure
  | RateLimited;

export function renameWhiteboard(
  sql: DomainSqlStorage,
  input: RenameWhiteboardInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): RenameWhiteboardResult {
  const open = admitToWhiteboard(sql, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  sql.exec(
    "UPDATE whiteboards SET name = ?, version = version + 1 WHERE id = ?",
    input.name,
    input.whiteboardId,
  );
  return { status: "ok", whiteboard: readWhiteboard(sql, input.whiteboardId) };
}

export type DeleteWhiteboardResult =
  | { status: "ok"; whiteboardId: string; conversationId: string }
  | { status: "not_allowed" }
  | AccessFailure
  | RateLimited;

/** Deletes a Whiteboard with everything drawn on it. */
export function deleteWhiteboard(
  sql: DomainSqlStorage,
  input: WhiteboardRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): DeleteWhiteboardResult {
  const open = admitToWhiteboard(sql, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const { conversationId, createdBy } = open.whiteboard;
  if (
    !canDeleteFromChannel(sql, open.visibility, conversationId, createdBy.id, input.actingUserId)
  ) {
    return { status: "not_allowed" };
  }
  sql.exec("DELETE FROM whiteboard_elements WHERE whiteboard_id = ?", input.whiteboardId);
  sql.exec("DELETE FROM whiteboards WHERE id = ?", input.whiteboardId);
  return { status: "ok", whiteboardId: input.whiteboardId, conversationId };
}

/** One element as it is stored: the fields the server needs, and its full JSON. */
export interface StoredElement {
  id: string;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  json: string;
}

export interface SaveElementsInput extends WhiteboardRefInput {
  elements: readonly StoredElement[];
}

export type SaveElementsResult =
  | {
      status: "ok";
      whiteboard: Whiteboard;
      /** Whether any sent element was stored. */
      changed: boolean;
      /** Stored JSON of each sent element that lost to an edit already saved. */
      newer: string[];
    }
  | { status: "too_many_elements" }
  | { status: "too_large" }
  | AccessFailure
  | RateLimited;

type ElementRow = {
  version: number;
  version_nonce: number;
  deleted_at: string | null;
  size: number;
  json: string;
};

/** Removes expired deletion markers, so erased shapes stop taking up room. */
function purgeDeletedElements(sql: DomainSqlStorage, whiteboardId: string, nowMs: number): void {
  const cutoff = new Date(nowMs - DELETED_ELEMENT_RETENTION_MS).toISOString();
  const { size } = sql
    .exec<{ size: number }>(
      `SELECT COALESCE(SUM(size), 0) AS size FROM whiteboard_elements
        WHERE whiteboard_id = ? AND deleted_at < ?`,
      whiteboardId,
      cutoff,
    )
    .one();
  if (Number(size) === 0) {
    return;
  }
  sql.exec(
    "DELETE FROM whiteboard_elements WHERE whiteboard_id = ? AND deleted_at < ?",
    whiteboardId,
    cutoff,
  );
  sql.exec("UPDATE whiteboards SET size = size - ? WHERE id = ?", Number(size), whiteboardId);
}

export function saveElements(
  sql: DomainSqlStorage,
  input: SaveElementsInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): SaveElementsResult {
  const open = admitToWhiteboard(sql, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const { whiteboardId } = input;
  purgeDeletedElements(sql, whiteboardId, nowMs);

  // Decide everything first: a refused save must leave nothing half written.
  const accepted: StoredElement[] = [];
  const newer: string[] = [];
  let countChange = 0;
  let sizeChange = 0;
  for (const element of input.elements) {
    const stored = sql
      .exec<ElementRow>(
        `SELECT version, version_nonce, deleted_at, size, json FROM whiteboard_elements
          WHERE whiteboard_id = ? AND element_id = ?`,
        whiteboardId,
        element.id,
      )
      .toArray()[0];
    if (stored !== undefined) {
      const current = {
        version: Number(stored.version),
        versionNonce: Number(stored.version_nonce),
      };
      if (!supersedes(element, current)) {
        if (supersedes(current, element)) {
          newer.push(stored.json);
        }
        continue;
      }
    }
    accepted.push(element);
    const wasLive = stored !== undefined && stored.deleted_at === null;
    countChange += Number(!element.isDeleted) - Number(wasLive);
    sizeChange += element.json.length - Number(stored?.size ?? 0);
  }

  if (accepted.length === 0) {
    return {
      status: "ok",
      whiteboard: open.whiteboard,
      changed: false,
      newer,
    };
  }

  const totals = sql
    .exec<{ element_count: number; size: number }>(
      "SELECT element_count, size FROM whiteboards WHERE id = ?",
      whiteboardId,
    )
    .one();
  // A full Whiteboard still takes changes that do not make it larger.
  if (countChange > 0 && Number(totals.element_count) + countChange > MAX_WHITEBOARD_ELEMENTS) {
    return { status: "too_many_elements" };
  }
  if (
    sizeChange > 0 &&
    accepted.some((element) => !element.isDeleted) &&
    Number(totals.size) + sizeChange > MAX_WHITEBOARD_SIZE
  ) {
    return { status: "too_large" };
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    `UPDATE whiteboards
        SET version = version + 1, updated_at = ?, element_count = element_count + ?,
            size = size + ?
      WHERE id = ?`,
    now,
    countChange,
    sizeChange,
    whiteboardId,
  );
  const whiteboard = readWhiteboard(sql, whiteboardId);
  for (const element of accepted) {
    sql.exec(
      `INSERT INTO whiteboard_elements (
         whiteboard_id, element_id, version, version_nonce, deleted_at, revision, size, json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (whiteboard_id, element_id) DO UPDATE SET
         version = excluded.version, version_nonce = excluded.version_nonce,
         deleted_at = excluded.deleted_at, revision = excluded.revision,
         size = excluded.size, json = excluded.json`,
      whiteboardId,
      element.id,
      element.version,
      element.versionNonce,
      element.isDeleted ? now : null,
      whiteboard.version,
      element.json.length,
      element.json,
    );
  }
  return { status: "ok", whiteboard, changed: true, newer };
}
