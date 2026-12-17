import type { MentionItem } from "../../src/shared/api";
import { assertMentionItem } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";

export interface MentionListResult {
  response: HttpResponse;
  mentions: MentionItem[];
  nextCursor: string | null;
}

export interface MentionQueryOptions {
  before?: string | null;
  limit?: string | number | null;
}

/** Builds the API path for GET /api/mentions with optional cursor/limit query. */
export function mentionsPath(options: MentionQueryOptions = {}): string {
  const params = new URLSearchParams();
  if (options.before !== undefined && options.before !== null) {
    params.set("before", options.before);
  }
  if (options.limit !== undefined && options.limit !== null) {
    params.set("limit", String(options.limit));
  }
  const query = params.toString();
  return query.length > 0 ? `/api/mentions?${query}` : "/api/mentions";
}

/** Requests GET /api/mentions through the real API; returns the raw response for negative tests. */
export function requestMentions(
  client: HttpClient,
  options: MentionQueryOptions & { signal?: AbortSignal } = {},
): Promise<HttpResponse> {
  return client.get(mentionsPath(options), { signal: options.signal });
}

/**
 * Fetches one Mentions page through the real API and validates every item.
 * Fails loudly unless the server answers 200; negative cases call
 * `requestMentions` directly.
 */
export async function fetchMentions(
  client: HttpClient,
  options: MentionQueryOptions & { signal?: AbortSignal } = {},
): Promise<MentionListResult> {
  const response = await requestMentions(client, options);
  if (response.status !== 200) {
    throw new Error(
      `Mentions fetch failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ mentions?: unknown; nextCursor?: unknown }>();
  if (
    !Array.isArray(body.mentions) ||
    (body.nextCursor !== null && typeof body.nextCursor !== "string")
  ) {
    throw new Error(`Mentions response is missing page metadata: ${response.bodyText}`);
  }
  return {
    response,
    mentions: body.mentions.map((item) => assertMentionItem(response, item)),
    nextCursor: body.nextCursor,
  };
}
