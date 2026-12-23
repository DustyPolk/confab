/**
 * How a Channel's row becomes the `ChannelSummary` that every read sends. Callers check
 * access: the summary of a private Channel, earlier names included, is for its members.
 */
import type { ChannelSummary, PreviousChannelSlug } from "../../shared/api";

/** The columns of `channels`, joined as `alias`, that a summary needs. */
export function channelSummaryColumns(alias: string): string {
  return `${alias}.slug AS channel_slug,
      ${alias}.visibility AS channel_visibility,
      ${alias}.is_general AS channel_is_general,
      ${alias}.topic AS channel_topic,
      ${alias}.archived_at AS channel_archived_at,
      (SELECT json_group_array(json_object('slug', p.slug, 'until', p.until))
         FROM channel_previous_slugs p
        WHERE p.conversation_id = ${alias}.conversation_id) AS channel_previous_slugs`;
}

export type ChannelSummaryColumns = {
  channel_slug: string;
  channel_visibility: string;
  channel_is_general: number;
  channel_topic: string | null;
  channel_archived_at: string | null;
  /** JSON. */
  channel_previous_slugs: string;
};

/** The same columns after a LEFT JOIN, all NULL (or an empty list) for a DM. */
export type OptionalChannelSummaryColumns = {
  [Column in keyof ChannelSummaryColumns]: ChannelSummaryColumns[Column] | null;
};

export function toChannelSummary(
  id: string,
  row: ChannelSummaryColumns,
  joined: boolean,
): ChannelSummary {
  return {
    id,
    slug: row.channel_slug,
    visibility: row.channel_visibility === "private" ? "private" : "public",
    isGeneral: Number(row.channel_is_general) === 1,
    joined,
    topic: row.channel_topic ?? null,
    archivedAt: row.channel_archived_at ?? null,
    previousSlugs: JSON.parse(row.channel_previous_slugs) as PreviousChannelSlug[],
  };
}

/** The summary for a member, or null when the row is a DM's. */
export function joinedChannelSummary(
  id: string,
  row: OptionalChannelSummaryColumns,
): ChannelSummary | null {
  return row.channel_slug === null ||
    (row.channel_visibility !== "public" && row.channel_visibility !== "private")
    ? null
    : toChannelSummary(id, row as ChannelSummaryColumns, true);
}
