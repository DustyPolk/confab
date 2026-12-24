/** What a web page says about itself in its head, as plain text. */
import {
  LINK_PREVIEW_DESCRIPTION_MAX_LENGTH,
  LINK_PREVIEW_TITLE_MAX_LENGTH,
} from "../../shared/link-preview";
import { plainLine } from "./text";

export interface PageSummary {
  readonly title: string | null;
  readonly description: string | null;
  /** The address of its picture, as the page wrote it. */
  readonly picture: string | null;
}

function charsetOf(contentType: string, bytes: Uint8Array): string {
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  return (
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(start)?.[1] ??
    "utf-8"
  );
}

function decode(contentType: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder(charsetOf(contentType, bytes)).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Reads the start of a page. Where a page says something more than once, the first one counts. */
export async function summarizePage(contentType: string, bytes: Uint8Array): Promise<PageSummary> {
  const said = new Map<string, string>();
  const say = (name: string, value: string | null): void => {
    if (value !== null && value.trim() !== "" && !said.has(name)) {
      said.set(name, value);
    }
  };
  let title = "";
  const rewriter = new HTMLRewriter()
    .on("meta", {
      element(meta) {
        const name = meta.getAttribute("property") ?? meta.getAttribute("name");
        if (name !== null) {
          say(name.trim().toLowerCase(), meta.getAttribute("content"));
        }
      },
    })
    .on("title", {
      text(chunk) {
        title += chunk.text;
        if (chunk.lastInTextNode) {
          say("title", title);
          title = "";
        }
      },
    });
  try {
    await rewriter.transform(new Response(decode(contentType, bytes))).arrayBuffer();
  } catch {
    // It gives up on some markup, usually long after the head. What it read until then counts.
  }
  const first = (...names: string[]): string | null => {
    const name = names.find((candidate) => said.has(candidate));
    return name === undefined ? null : said.get(name)!;
  };
  return {
    title: plainLine(first("og:title", "twitter:title", "title"), LINK_PREVIEW_TITLE_MAX_LENGTH),
    description: plainLine(
      first("og:description", "twitter:description", "description"),
      LINK_PREVIEW_DESCRIPTION_MAX_LENGTH,
    ),
    picture: plainLine(
      first("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"),
      2048,
    ),
  };
}
