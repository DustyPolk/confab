/**
 * Link previews: what a web page says about itself, shown under the Message
 * that links to it. The server fetches the page (`src/worker/link-preview/`),
 * so the browsers of the readers never contact it.
 */
import { parseMarkdown, type BlockNode, type InlineNode, type ListNode } from "./markdown";

export const LINK_PREVIEW_TITLE_MAX_LENGTH = 200;
export const LINK_PREVIEW_DESCRIPTION_MAX_LENGTH = 300;

/** The picture of a Link preview. */
export const linkPreviewPicturePath = (previewId: string): string =>
  `/api/link-previews/${encodeURIComponent(previewId)}`;

/** The name of the site that a link leads to, by its address and never by what the page calls itself. */
export function linkHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const isWebAddress = (url: string): boolean => /^https?:/i.test(url);

function firstInline(nodes: readonly InlineNode[]): string | null {
  for (const node of nodes) {
    if (node.type === "link" && isWebAddress(node.url)) {
      return node.url;
    }
    if (node.type === "strong" || node.type === "em" || node.type === "strike") {
      const url = firstInline(node.children);
      if (url !== null) {
        return url;
      }
    }
  }
  return null;
}

function firstInList(list: ListNode): string | null {
  for (const item of list.items) {
    const url = firstInline(item.children) ?? firstOf(item.lists, firstInList);
    if (url !== null) {
      return url;
    }
  }
  return null;
}

function firstOf<T>(nodes: readonly T[], find: (node: T) => string | null): string | null {
  for (const node of nodes) {
    const url = find(node);
    if (url !== null) {
      return url;
    }
  }
  return null;
}

function firstInBlock(block: BlockNode): string | null {
  switch (block.type) {
    case "paragraph":
      return firstInline(block.children);
    case "blockquote":
      return firstOf(block.children, firstInBlock);
    case "list":
      return firstInList(block);
    case "code-block":
      return null;
  }
}

/** The link that a Message shows a preview of: the first one to a website, as readers see it. Code has none. */
export const previewedLink = (body: string): string | null =>
  /https?:/i.test(body) ? firstOf(parseMarkdown(body), firstInBlock) : null;
