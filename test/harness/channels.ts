import type { ChannelSummary, ChannelVisibility } from "../../src/shared/api";
import { assertChannelSummary } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";
import { uniqueChannelSlug } from "./ids";

export interface CreateChannelResult {
  response: HttpResponse;
  channel: ChannelSummary;
}

export interface CreateChannelOptions {
  /** Unique lowercase slug; defaults to a generated unique slug. */
  slug?: string;
  visibility?: ChannelVisibility;
}

/**
 * Creates a Channel through POST /api/channels and returns its summary. The
 * acting client (an active Member) is auto-joined by the server.
 */
export async function createChannel(
  client: HttpClient,
  options: CreateChannelOptions = {},
): Promise<CreateChannelResult> {
  const slug = options.slug ?? uniqueChannelSlug("channel");
  const visibility = options.visibility ?? "public";
  const response = await client.post("/api/channels", { json: { slug, visibility } });
  if (response.status !== 201) {
    throw new Error(
      `Channel creation for ${slug} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ channel?: unknown }>();
  return { response, channel: assertChannelSummary(response, body.channel) };
}
