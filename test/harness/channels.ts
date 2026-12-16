import type { HttpClient, HttpResponse } from "./http";
import { uniqueChannelSlug } from "./ids";

export interface CreatedChannelSummary {
  id: string;
  slug: string;
  visibility: "public" | "private";
  isGeneral: boolean;
  joined: boolean;
}

export interface CreateChannelResult {
  response: HttpResponse;
  channel: CreatedChannelSummary;
}

export interface CreateChannelOptions {
  /** Unique lowercase slug; defaults to a generated unique slug. */
  slug?: string;
  visibility?: "public" | "private";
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
  const body = response.json<{ channel?: Partial<CreatedChannelSummary> }>();
  const channel = body.channel;
  if (
    channel === undefined ||
    typeof channel.id !== "string" ||
    typeof channel.slug !== "string" ||
    (channel.visibility !== "public" && channel.visibility !== "private") ||
    typeof channel.isGeneral !== "boolean" ||
    typeof channel.joined !== "boolean"
  ) {
    throw new Error(`Channel creation response is missing a Channel summary: ${response.bodyText}`);
  }
  return { response, channel: channel as CreatedChannelSummary };
}
