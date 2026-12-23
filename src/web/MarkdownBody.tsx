import { Fragment, useMemo, type ReactNode } from "react";

import type { ChannelMention, MessageMention } from "../shared/api";
import { parseMarkdown, type BlockNode, type InlineNode } from "../shared/markdown";
import { isPartOfChannelMention } from "../shared/mentions";
import { countOnlyEmoji } from "../shared/reactions";
import { buildSearchExcerpt } from "../shared/search-excerpt";
import type { SearchTerm } from "../shared/search";
import { MessageEmoji, useAllCustomEmojiExist } from "./custom-emoji";
import { useUserIdentity } from "./user-identity";

export interface MarkdownBodyProps {
  /** Canonical Message source text. Never interpreted as HTML. */
  body: string;
  /** Structured direct Mentions resolved for this Message. */
  mentions: readonly MessageMention[];
  /** The Channel-wide Mention this Message was sent with, if any. */
  channelMention?: ChannelMention | null;
  /** Optional acting Member's User ID to highlight self-mentions in warm Slack yellow. */
  currentUserId?: string;
  /**
   * Optional renderer for plain text runs, used by Search to mark matched
   * terms. It receives source text and must return React nodes, never markup.
   */
  renderText?: (text: string) => ReactNode;
}

interface RenderContext {
  readonly mentionByHandle: ReadonlyMap<string, MessageMention>;
  readonly channelMention: ChannelMention | null;
  readonly currentUserId: string | undefined;
  readonly renderText: (text: string) => ReactNode;
}

const plainText = (text: string): ReactNode => text;

/**
 * Safely renders the Message Markdown subset from the shared parser AST. Every
 * text and raw-HTML token is rendered as React text (never
 * `dangerouslySetInnerHTML`), so `<script>`, `<img>`, `<iframe>`, and other
 * embeds can never be interpreted. Links were restricted to http/https/mailto
 * by the parser and open in a new tab with `noopener noreferrer nofollow`.
 *
 * Mention chips are rendered only when the parsed `@handle` token matches a
 * structured Mention from the Message DTO, or is a word of the Channel-wide
 * Mention the Message was sent with; every other handle is rendered as the
 * original plain text. `:name:` works the same way with the Custom emoji that
 * exist, whose picture comes from their ID and never from the Message.
 */
export function MarkdownBody({
  body,
  mentions,
  channelMention = null,
  currentUserId,
  renderText = plainText,
}: MarkdownBodyProps): React.JSX.Element {
  const blocks = useMemo(() => parseMarkdown(body), [body]);
  const largeNames = useMemo(() => onlyEmojiIn(blocks), [blocks]);
  const context = useRenderContext(mentions, channelMention, currentUserId, renderText);
  const content = renderBlocks(blocks, context);
  return largeNames === null ? <>{content}</> : <LargeEmoji names={largeNames}>{content}</LargeEmoji>;
}

/** With more emoji than this they are no larger than text. */
const LARGE_EMOJI_MAX = 3;

/** The names of the Custom emoji in a Message of nothing but one to three emoji, or null for any other. */
function onlyEmojiIn(blocks: readonly BlockNode[]): string[] | null {
  const [block, ...others] = blocks;
  if (block?.type !== "paragraph" || others.length > 0) {
    return null;
  }
  const names: string[] = [];
  let count = 0;
  for (const node of block.children) {
    if (node.type === "emoji") {
      names.push(node.name);
      count += 1;
    } else {
      const unicode = node.type === "text" ? countOnlyEmoji(node.text) : null;
      if (unicode === null) {
        return null;
      }
      count += unicode;
    }
  }
  return count >= 1 && count <= LARGE_EMOJI_MAX ? names : null;
}

/** A name that shows as text makes it a Message with text, so nothing is large then. */
function LargeEmoji({
  names,
  children,
}: {
  names: readonly string[];
  children: ReactNode;
}): React.JSX.Element {
  return useAllCustomEmojiExist(names) ? (
    <div className="large-emoji" data-testid="large-emoji">
      {children}
    </div>
  ) : (
    <>{children}</>
  );
}

export interface MarkdownExcerptProps extends Omit<MarkdownBodyProps, "renderText"> {
  /** Search terms that centre the excerpt on the first match. */
  terms: readonly SearchTerm[];
  /** Visible-character budget of the excerpt, ellipses excluded. */
  maxLength?: number;
  renderText?: (text: string) => ReactNode;
}

/**
 * Renders a one-line excerpt of a Message body with the same inline renderer
 * as `MarkdownBody`, so formatting, links, and mentions look as they do in the
 * timeline while the cut stays balanced (see `buildSearchExcerpt`).
 */
export function MarkdownExcerpt({
  body,
  mentions,
  channelMention = null,
  currentUserId,
  terms,
  maxLength,
  renderText = plainText,
}: MarkdownExcerptProps): React.JSX.Element | null {
  const nodes = useMemo(
    () => buildSearchExcerpt(body, terms, maxLength),
    [body, terms, maxLength],
  );
  const context = useRenderContext(mentions, channelMention, currentUserId, renderText);
  if (nodes.length === 0) {
    return null;
  }
  return <p className="markdown-paragraph">{renderInline(nodes, context)}</p>;
}

function useRenderContext(
  mentions: readonly MessageMention[],
  channelMention: ChannelMention | null,
  currentUserId: string | undefined,
  renderText: (text: string) => ReactNode,
): RenderContext {
  const { resolveUser } = useUserIdentity();
  const mentionByHandle = useMemo(() => {
    const map = new Map<string, MessageMention>();
    for (const mention of mentions) {
      map.set(mention.handle.toLowerCase(), resolveUser(mention));
    }
    return map;
  }, [mentions, resolveUser]);
  return { mentionByHandle, channelMention, currentUserId, renderText };
}

function renderInline(nodes: readonly InlineNode[], context: RenderContext): ReactNode[] {
  const { mentionByHandle, currentUserId, renderText } = context;
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return <Fragment key={index}>{renderText(node.text)}</Fragment>;
      case "html":
        // Raw HTML-looking source is inert literal text, never markup.
        return <Fragment key={index}>{renderText(node.text)}</Fragment>;
      case "code":
        return (
          <code key={index} className="markdown-inline-code" data-testid="markdown-inline-code">
            {node.text}
          </code>
        );
      case "strong":
        return (
          <strong key={index}>{renderInline(node.children, context)}</strong>
        );
      case "em":
        return <em key={index}>{renderInline(node.children, context)}</em>;
      case "strike":
        return <del key={index}>{renderInline(node.children, context)}</del>;
      case "link":
        return (
          <a
            key={index}
            className="markdown-link"
            data-testid="message-link"
            href={node.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
          >
            {renderInline(node.children, context)}
          </a>
        );
      case "emoji":
        return <MessageEmoji key={index} name={node.name} text={node.text} />;
      case "mention": {
        if (isPartOfChannelMention(context.channelMention, node.handle)) {
          return (
            <span
              key={index}
              className="mention-chip mention-chip--self"
              data-testid="channel-mention-chip"
              title={
                context.channelMention === "here"
                  ? "Alerted everyone who was online"
                  : "Alerted everyone in the channel"
              }
            >
              {node.text}
            </span>
          );
        }
        const mention = mentionByHandle.get(node.handle);
        if (mention === undefined) {
          return <Fragment key={index}>{node.text}</Fragment>;
        }
        const isSelf = currentUserId !== undefined && mention.id === currentUserId;
        return (
          <span
            key={index}
            className={`mention-chip${isSelf ? " mention-chip--self" : ""}`}
            data-testid="mention-chip"
            data-mention-handle={mention.handle}
            data-mention-user-id={mention.id}
            title={`${mention.displayName} (@${mention.handle})`}
          >
            @{mention.handle}
          </span>
        );
      }
    }
  });
}

function renderBlocks(blocks: readonly BlockNode[], context: RenderContext): ReactNode[] {
  return blocks.map((block, index) => {
    switch (block.type) {
      case "paragraph":
        return (
          <p key={index} className="markdown-paragraph">
            {renderInline(block.children, context)}
          </p>
        );
      case "blockquote":
        return (
          <blockquote
            key={index}
            className="markdown-blockquote"
            data-testid="markdown-blockquote"
          >
            {renderBlocks(block.children, context)}
          </blockquote>
        );
      case "code-block":
        return (
          <pre
            key={index}
            className="markdown-code-block"
            data-testid="markdown-code-block"
            data-language={block.language ?? undefined}
          >
            <code>{block.code}</code>
          </pre>
        );
      case "list": {
        const items = block.items.map((item, itemIndex) => (
          <li key={itemIndex}>
            {renderInline(item.children, context)}
            {renderBlocks(item.lists, context)}
          </li>
        ));
        return block.ordered ? (
          <ol key={index} className="markdown-list" start={block.start}>
            {items}
          </ol>
        ) : (
          <ul key={index} className="markdown-list">
            {items}
          </ul>
        );
      }
    }
  });
}
