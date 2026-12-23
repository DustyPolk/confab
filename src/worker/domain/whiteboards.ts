/**
 * Channel Whiteboards against the Workspace DO database.
 *
 * Callers run these functions inside one DO `transactionSync`. Who may do what,
 * the write throttle, and the limit per Channel come from `channel-content`.
 * What is a Whiteboard's own:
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
import {
  admitToContent,
  createContent,
  deleteContent,
  listContent,
  openContent,
  readWritten,
  renameContent,
  toPerson,
  type AccessFailure,
  type Archived,
  type ChannelRefInput,
  type ContentKind,
  type CreateContentResult,
  type DeleteContentResult,
  type ListContentResult,
  type RateLimited,
  type WriteContentResult,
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

const WHITEBOARDS: ContentKind<Whiteboard> = {
  table: "whiteboards",
  limitPerChannel: MAX_WHITEBOARDS_PER_CHANNEL,
  writeBucket: whiteboardWriteRateLimitBucket,
  find(sql, id) {
    const row = sql.exec<WhiteboardRow>(`${WHITEBOARD_SELECT} WHERE w.id = ?`, id).toArray()[0];
    return row === undefined ? null : toWhiteboard(row);
  },
  list(sql, conversationId) {
    return sql
      .exec<WhiteboardRow>(
        `${WHITEBOARD_SELECT} WHERE w.conversation_id = ? ORDER BY w.created_at, w.id`,
        conversationId,
      )
      .toArray()
      .map(toWhiteboard);
  },
  insert(sql, { id, conversationId, name, actingUserId }, now) {
    sql.exec(
      `INSERT INTO whiteboards (
         id, conversation_id, name, created_by, created_at, updated_at, version,
         element_count, size
       ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0)`,
      id,
      conversationId,
      name,
      actingUserId,
      now,
      now,
    );
  },
  rename(sql, { id, name }) {
    sql.exec("UPDATE whiteboards SET name = ?, version = version + 1 WHERE id = ?", name, id);
  },
  deleteInside(sql, id) {
    sql.exec("DELETE FROM whiteboard_elements WHERE whiteboard_id = ?", id);
  },
};

export type ListWhiteboardsInput = ChannelRefInput;
export type ListWhiteboardsResult = ListContentResult<Whiteboard>;

export function listWhiteboards(
  sql: DomainSqlStorage,
  input: ListWhiteboardsInput,
): ListWhiteboardsResult {
  return listContent(sql, WHITEBOARDS, input);
}

export interface WhiteboardRefInput {
  actingUserId: string;
  whiteboardId: string;
}

export interface CreateWhiteboardInput extends WhiteboardRefInput {
  conversationId: string;
  name: string;
}

export type CreateWhiteboardResult = CreateContentResult<Whiteboard>;

export function createWhiteboard(
  sql: DomainSqlStorage,
  input: CreateWhiteboardInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): CreateWhiteboardResult {
  return createContent(sql, WHITEBOARDS, { ...input, id: input.whiteboardId }, rateLimit, nowMs);
}

export interface RenameWhiteboardInput extends WhiteboardRefInput {
  name: string;
}

export type RenameWhiteboardResult = WriteContentResult<Whiteboard>;

export function renameWhiteboard(
  sql: DomainSqlStorage,
  input: RenameWhiteboardInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): RenameWhiteboardResult {
  return renameContent(sql, WHITEBOARDS, { ...input, id: input.whiteboardId }, rateLimit, nowMs);
}

export type DeleteWhiteboardResult = DeleteContentResult<Whiteboard>;

/** Deletes a Whiteboard with everything drawn on it. */
export function deleteWhiteboard(
  sql: DomainSqlStorage,
  input: WhiteboardRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): DeleteWhiteboardResult {
  return deleteContent(sql, WHITEBOARDS, { ...input, id: input.whiteboardId }, rateLimit, nowMs);
}

export interface GetWhiteboardInput extends WhiteboardRefInput {
  /** Return only what changed after this version, deleted elements included. */
  since: number | null;
}

export type GetWhiteboardResult =
  | {
      status: "ok";
      item: Whiteboard;
      /** One JSON document per element. */
      elements: string[];
    }
  | AccessFailure;

export function getWhiteboard(
  sql: DomainSqlStorage,
  input: GetWhiteboardInput,
): GetWhiteboardResult {
  const { actingUserId, whiteboardId, since } = input;
  const open = openContent(sql, WHITEBOARDS, { actingUserId, id: whiteboardId });
  if (open.status !== "ok") {
    return open;
  }
  const rows =
    since === null
      ? sql.exec<{ json: string }>(
          "SELECT json FROM whiteboard_elements WHERE whiteboard_id = ? AND deleted_at IS NULL",
          whiteboardId,
        )
      : sql.exec<{ json: string }>(
          "SELECT json FROM whiteboard_elements WHERE whiteboard_id = ? AND revision > ?",
          whiteboardId,
          since,
        );
  return {
    status: "ok",
    item: open.item,
    elements: rows.toArray().map((row) => row.json),
  };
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
      item: Whiteboard;
      /** Whether any sent element was stored. */
      changed: boolean;
      /** Stored JSON of each sent element that lost to an edit already saved. */
      newer: string[];
    }
  | { status: "too_many_elements" }
  | { status: "too_large" }
  | AccessFailure
  | RateLimited
  | Archived;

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
  const { actingUserId, whiteboardId } = input;
  const open = admitToContent(
    sql,
    WHITEBOARDS,
    { actingUserId, id: whiteboardId },
    rateLimit,
    nowMs,
  );
  if (open.status !== "ok") {
    return open;
  }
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
    return { status: "ok", item: open.item, changed: false, newer };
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
  const whiteboard = readWritten(sql, WHITEBOARDS, whiteboardId);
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
  return { status: "ok", item: whiteboard, changed: true, newer };
}
