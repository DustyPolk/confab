import { useAppMenuActions } from "./context-menu/app-actions";
import { resolveMessageRegionMenu } from "./context-menu/message-region";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  MemberDirectoryEntry,
  SearchHighlightRange,
  SearchResultItem,
} from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
import { findChannelBySlug } from "../shared/channels";
import {
  SEARCH_QUERY_MAX_LENGTH,
  computeHighlightRanges,
  parseSearchQuery,
  splitTextWithHighlights,
  type SearchTerm,
  updateSearchQueryFilter,
} from "../shared/search";
import { isWebhookAuthor } from "../shared/webhooks";
import { ApiRequestError, fetchMembers, fetchSearch } from "./api";
import { CloseIcon, PaperclipIcon, SearchIcon } from "./Icons";
import { MarkdownExcerpt } from "./MarkdownBody";
import { formatMessageTimestamp } from "./MessageItem";
import { isTouchPrimary } from "./touch";
import { UserAvatar } from "./UserAvatar";
import { WebhookBadge } from "./WebhookBadge";
import { useUserIdentity } from "./user-identity";
import type { UserIdentityProjection } from "./user-identity-store";
import {
  HOME_PATH,
  SEARCH_PATH,
  buildConversationMessagePath,
  buildSearchPath,
  channelPath,
  dmConversationPath,
  handleSpaLinkClick,
} from "./router";

export interface SearchPageProps {
  session: AuthSessionResponse;
  /** Initial / URL-driven query string from `/search?q=...`. */
  initialQuery: string;
  /** Joined Channels for the `in:#channel` filter control. */
  joinedChannels: readonly ChannelSummary[];
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
  onSignedOut: () => void;
}

interface SearchDestination {
  conversationHref: string;
  openHref: string;
  conversationLabel: string;
  openLabel: string;
}

function destinationFor(
  item: SearchResultItem,
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): SearchDestination {
  const { conversation } = item;
  // The Channel may have been renamed since this list was loaded.
  const channel =
    joinedChannels.find(({ id }) => id === conversation.channel?.id) ?? conversation.channel;
  const conversationHref =
    channel === null
      ? dmConversationPath(conversation.id)
      : channel.isGeneral
        ? HOME_PATH
        : channelPath(channel.slug);
  const dmName =
    conversation.dm !== null
      ? directMessageName(directMessagePeople(conversation.dm).map(identity.resolveUser))
      : "Unknown";
  const conversationLabel =
    channel !== null ? `#${channel.slug}` : `DM with ${dmName}`;
  const contextLabel = conversationLabel;

  if (item.thread !== null) {
    return {
      conversationHref,
      openHref: buildConversationMessagePath(conversationHref, {
        sequence: item.thread.rootSequence,
        threadRootId: item.thread.rootMessageId,
        replyId: item.message.id,
      }),
      conversationLabel,
      openLabel: `Open thread in ${contextLabel}`,
    };
  }
  return {
    conversationHref,
    openHref: buildConversationMessagePath(conversationHref, {
      sequence: item.message.sequence,
    }),
    conversationLabel,
    openLabel: `Open in ${contextLabel}`,
  };
}

function searchThreadSummary(
  item: SearchResultItem,
  identity: UserIdentityProjection,
  joinedChannels: readonly ChannelSummary[],
): { href: string; label: string } | null {
  if (item.thread === null) {
    return null;
  }
  const destination = destinationFor(item, identity, joinedChannels);
  if (item.thread.rootDeleted) {
    return {
      href: destination.openHref,
      label: "Replying in Thread · root message deleted",
    };
  }
  const excerpt =
    item.thread.rootExcerpt.length > 0 ? `: ${item.thread.rootExcerpt}` : "";
  return {
    href: destination.openHref,
    label: `Replying in Thread · ${identity.resolveDisplayName(item.thread.rootAuthor)}${excerpt}`,
  };
}

function HighlightedText({
  text,
  ranges,
}: {
  text: string;
  ranges: readonly SearchHighlightRange[];
}): React.JSX.Element {
  const segments = splitTextWithHighlights(text, ranges);
  return (
    <>
      {segments.map((segment, index) =>
        segment.highlighted ? (
          <mark className="search-highlight" key={index}>
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

/**
 * Full-text Search view (`/search`): searches live Messages, Replies, and
 * Attachment filenames across the Member's Channels and DMs with inline
 * `in:#slug`, `from:@handle`, and `has:attachment` filter controls, safe
 * React text-node highlighting, cursor pagination, and deep links to
 * `?message=<seq>` (plus `?thread=<rootId>&reply=<replyId>` for Replies).
 */
export function SearchPage({
  session,
  initialQuery,
  joinedChannels,
  onNavigate,
  onSignedOut,
}: SearchPageProps): React.JSX.Element {
  const userIdentity = useUserIdentity();
  const appActions = useAppMenuActions();
  const [inputValue, setInputValue] = useState(initialQuery);
  const [submittedQuery, setSubmittedQuery] = useState(initialQuery.trim());
  const submittedTerms = useMemo<readonly SearchTerm[]>(() => {
    const parsed = parseSearchQuery(submittedQuery);
    return parsed.ok ? parsed.value.terms : [];
  }, [submittedQuery]);
  const renderMatchedText = useMemo(() => {
    const terms = submittedTerms;
    return (text: string) => <HighlightedText text={text} ranges={computeHighlightRanges(text, terms)} />;
  }, [submittedTerms]);
  const [results, setResults] = useState<SearchResultItem[] | null>(null);
  const resultsRef = useRef<SearchResultItem[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [members, setMembers] = useState<MemberDirectoryEntry[]>([]);

  const inputRef = useRef<HTMLInputElement>(null);
  const requestSeq = useRef(0);
  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;

  const resultMenuTargets = useContextMenuTargets((target) =>
    resolveMessageRegionMenu(target, {
      viewerId: session.user.id,
      canModeratePublicChannel: false,
      wired: { openThread: false, edit: false, delete: false, react: false, pin: false },
      findMessage: (messageId) =>
        resultsRef.current?.find((item) => item.messageId === messageId)?.message ?? null,
      isPinned: () => false,
      linkPath: (message) => {
        const item = resultsRef.current?.find((candidate) => candidate.messageId === message.id);
        return item === undefined
          ? null
          : destinationFor(item, userIdentity, joinedChannels).openHref;
      },
      navigate: onNavigate,
      openDirectMessage: appActions?.openDirectMessage,
    }),
  );

  const commitResults = useCallback((next: SearchResultItem[] | null): void => {
    resultsRef.current = next;
    setResults(next);
  }, []);

  const commitNextCursor = useCallback((next: string | null): void => {
    nextCursorRef.current = next;
    setNextCursor(next);
  }, []);

  useEffect(() => {
    // On a phone this is a tab that is passed through, and the keyboard would cover it.
    if (!isTouchPrimary()) {
      inputRef.current?.focus();
    }
  }, []);

  // Sync local query state when the URL `?q=` parameter changes (for example
  // from Quick Switcher or browser back/forward).
  useEffect(() => {
    const trimmed = initialQuery.trim();
    setInputValue(initialQuery);
    setSubmittedQuery(trimmed);
  }, [initialQuery]);

  // Load active Members once for the `from:@handle` filter dropdown.
  useEffect(() => {
    const controller = new AbortController();
    void fetchMembers(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) {
          setMembers(response.members);
        }
      })
      .catch(() => {
        // Non-critical for search; users can still type `from:@handle` directly.
      });
    return () => {
      controller.abort();
    };
  }, []);

  const parsedInput = useMemo(() => parseSearchQuery(inputValue), [inputValue]);
  const activeFilters = parsedInput.ok
    ? parsedInput.value.filters
    : { channelSlug: null, fromHandle: null, hasAttachment: false, conflicting: false };

  const executeSearch = useCallback(
    async (query: string, signal?: AbortSignal): Promise<void> => {
      const trimmed = query.trim();
      const seq = ++requestSeq.current;
      if (trimmed.length === 0) {
        commitResults(null);
        commitNextCursor(null);
        setSearching(false);
        setErrorMessage(null);
        setOlderError(null);
        return;
      }

      setSearching(true);
      setErrorMessage(null);
      setOlderError(null);
      try {
        const response = await fetchSearch({ q: trimmed, signal });
        if (signal?.aborted === true || seq !== requestSeq.current) {
          return;
        }
        commitResults(response.results);
        commitNextCursor(response.nextCursor);
      } catch (error) {
        if (signal?.aborted === true || seq !== requestSeq.current) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOutRef.current();
            return;
          }
          setErrorMessage(error.message);
          commitResults(null);
          commitNextCursor(null);
          return;
        }
        setErrorMessage("Could not search messages. Please try again.");
        commitResults(null);
        commitNextCursor(null);
      } finally {
        if (signal?.aborted !== true && seq === requestSeq.current) {
          setSearching(false);
        }
      }
    },
    [commitResults, commitNextCursor],
  );

  useEffect(() => {
    const controller = new AbortController();
    void executeSearch(submittedQuery, controller.signal);
    return () => {
      controller.abort();
    };
  }, [submittedQuery, executeSearch]);

  function submitQuery(rawQuery: string): void {
    const trimmed = rawQuery.trim();
    setInputValue(rawQuery);
    if (trimmed.length === 0) {
      setErrorMessage("Enter a search query or filter.");
      return;
    }
    setSubmittedQuery(trimmed);
    onNavigate(buildSearchPath(trimmed), { replace: trimmed === initialQuery.trim() });
  }

  function handleFormSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    submitQuery(inputValue);
  }

  function handleFilterUpdate(update: {
    channelSlug?: string | null;
    fromHandle?: string | null;
    hasAttachment?: boolean;
  }): void {
    const nextQuery = updateSearchQueryFilter(inputValue, update);
    setInputValue(nextQuery);
    const trimmed = nextQuery.trim();
    if (trimmed.length === 0) {
      setSubmittedQuery("");
      onNavigate(SEARCH_PATH, { replace: true });
      return;
    }
    setSubmittedQuery(trimmed);
    onNavigate(buildSearchPath(trimmed), { replace: true });
  }

  function handleClear(): void {
    setInputValue("");
    setSubmittedQuery("");
    setErrorMessage(null);
    commitResults(null);
    commitNextCursor(null);
    onNavigate(SEARCH_PATH, { replace: true });
    inputRef.current?.focus();
  }

  async function handleLoadOlder(): Promise<void> {
    const cursor = nextCursorRef.current;
    if (loadingOlder || cursor === null || submittedQuery.length === 0) {
      return;
    }
    const seq = requestSeq.current;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const response = await fetchSearch({ q: submittedQuery, before: cursor });
      if (seq !== requestSeq.current) {
        return;
      }
      const existing = resultsRef.current ?? [];
      const seen = new Set(existing.map((item) => item.messageId));
      const appended = response.results.filter((item) => !seen.has(item.messageId));
      commitResults([...existing, ...appended]);
      commitNextCursor(response.nextCursor);
    } catch (error) {
      if (seq !== requestSeq.current) {
        return;
      }
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOutRef.current();
          return;
        }
        setOlderError(error.message);
        return;
      }
      setOlderError("Could not load older results. Please try again.");
    } finally {
      setLoadingOlder(false);
    }
  }

  function handleLinkClick(event: React.MouseEvent<HTMLAnchorElement>, path: string): void {
    handleSpaLinkClick(event, path, onNavigate);
  }

  const sortedChannels = useMemo(
    () =>
      [...joinedChannels].sort((left, right) =>
        left.isGeneral ? -1 : right.isGeneral ? 1 : left.slug.localeCompare(right.slug),
      ),
    [joinedChannels],
  );
  // A filter with an old name of a Channel, as in a kept link, stands for that Channel.
  const filteredSlug =
    activeFilters.channelSlug === null
      ? null
      : (findChannelBySlug(joinedChannels, activeFilters.channelSlug)?.slug ??
        activeFilters.channelSlug);
  const sortedMembers = useMemo(
    () => [...members].sort((left, right) => left.handle.localeCompare(right.handle)),
    [members],
  );

  const hasAnyActiveFilter =
    activeFilters.channelSlug !== null ||
    activeFilters.fromHandle !== null ||
    activeFilters.hasAttachment;

  return (
    <div className="search-view">
      <header className="conversation-header conversation-header--stacked search-header">
        <h2>Search</h2>
        <p className="conversation-subtitle">
          Search Messages, Replies, and Attachment filenames across your Channels and DMs.
        </p>
      </header>

      <div className="page-scroll">
        <div className="page-scroll-inner search-content">
          <form className="search-form" role="search" onSubmit={handleFormSubmit}>
            <div className="search-input-row">
              <span className="search-input-icon" aria-hidden="true">
                <SearchIcon size={16} />
              </span>
              <input
                ref={inputRef}
                type="search"
                className="search-query-input"
                data-testid="search-query-input"
                aria-label="Search messages"
                maxLength={SEARCH_QUERY_MAX_LENGTH}
                placeholder='Search Messages, Attachments, or try in:#general from:@handle has:attachment "exact phrase"…'
                value={inputValue}
                onChange={(event) => {
                  setInputValue(event.target.value);
                  if (errorMessage !== null) {
                    setErrorMessage(null);
                  }
                }}
              />
              {inputValue.length > 0 ? (
                <button
                  type="button"
                  className="search-clear-btn"
                  aria-label="Clear search"
                  data-testid="search-clear-button"
                  onClick={handleClear}
                >
                  <CloseIcon size={15} />
                </button>
              ) : null}
              <button
                type="submit"
                className="button button--primary"
                data-testid="search-submit-button"
                disabled={searching}
              >
                {searching ? "Searching…" : "Search"}
              </button>
            </div>

            <div className="search-filters" data-testid="search-filters">
              <label className="search-filter-field">
                <span className="search-filter-label">In channel</span>
                <select
                  className="search-filter-select"
                  aria-label="Filter by channel"
                  data-testid="search-filter-channel"
                  value={filteredSlug ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    handleFilterUpdate({ channelSlug: value.length > 0 ? value : null });
                  }}
                >
                  <option value="">All conversations</option>
                  {sortedChannels.map((channel) => (
                    <option key={channel.id} value={channel.slug}>
                      #{channel.slug}
                    </option>
                  ))}
                  {filteredSlug !== null &&
                  !sortedChannels.some((channel) => channel.slug === filteredSlug) ? (
                    <option value={filteredSlug}>#{filteredSlug}</option>
                  ) : null}
                </select>
              </label>

              <label className="search-filter-field">
                <span className="search-filter-label">From</span>
                <select
                  className="search-filter-select"
                  aria-label="Filter by author"
                  data-testid="search-filter-author"
                  value={activeFilters.fromHandle ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    handleFilterUpdate({ fromHandle: value.length > 0 ? value : null });
                  }}
                >
                  <option value="">Anyone</option>
                  {sortedMembers.map((member) => (
                    <option key={member.id} value={member.handle}>
                      {member.displayName} (@{member.handle})
                    </option>
                  ))}
                  {activeFilters.fromHandle !== null &&
                  !sortedMembers.some((member) => member.handle === activeFilters.fromHandle) ? (
                    <option value={activeFilters.fromHandle}>@{activeFilters.fromHandle}</option>
                  ) : null}
                </select>
              </label>

              <button
                type="button"
                className={`search-filter-toggle${activeFilters.hasAttachment ? " search-filter-toggle--active" : ""}`}
                data-testid="search-filter-attachment"
                aria-pressed={activeFilters.hasAttachment}
                onClick={() =>
                  handleFilterUpdate({ hasAttachment: !activeFilters.hasAttachment })
                }
              >
                <PaperclipIcon size={14} />
                <span>Has attachment</span>
              </button>

              {hasAnyActiveFilter ? (
                <button
                  type="button"
                  className="button button--ghost search-filter-reset"
                  data-testid="search-filter-reset"
                  onClick={() =>
                    handleFilterUpdate({
                      channelSlug: null,
                      fromHandle: null,
                      hasAttachment: false,
                    })
                  }
                >
                  Clear filters
                </button>
              ) : null}
            </div>
          </form>

          {errorMessage !== null ? (
            <div className="channel-list-state">
              <div className="alert alert--error" role="alert">
                {errorMessage}
              </div>
              {submittedQuery.length > 0 ? (
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => {
                    void executeSearch(submittedQuery);
                  }}
                >
                  Try again
                </button>
              ) : null}
            </div>
          ) : null}

          {searching && results === null ? (
            <p className="muted" role="status">
              Searching…
            </p>
          ) : submittedQuery.length === 0 && results === null ? (
            <div className="conversation-empty search-empty">
              <p className="empty-title">Find past Messages and Attachments</p>
              <p className="muted">
                Combine words, quoted <code>&quot;exact phrases&quot;</code>, and filters like{" "}
                <code>in:#general</code>, <code>from:@handle</code>, or <code>has:attachment</code>.
              </p>
            </div>
          ) : results !== null && results.length === 0 ? (
            <div className="conversation-empty search-empty" role="status">
              <p className="empty-title">No messages matched your search</p>
              <p className="muted">
                Try different keywords, fewer filters, or check that you belong to the Channel.
              </p>
            </div>
          ) : results !== null ? (
            <>
              <p className="search-result-count muted" role="status">
                Showing {results.length} {results.length === 1 ? "result" : "results"}
                {nextCursor !== null ? "+" : ""} for &ldquo;{submittedQuery}&rdquo;
              </p>

              <ol
                className="mention-list search-result-list"
                aria-label="Search results"
                {...resultMenuTargets}
              >
                {results.map((item) => {
                  const author = userIdentity.resolveUser(item.message.author);
                  const destination = destinationFor(item, userIdentity, joinedChannels);
                  const threadSummary = searchThreadSummary(item, userIdentity, joinedChannels);
                  const attachmentHighlightsById = new Map(
                    item.highlights.attachments.map((entry) => [entry.attachmentId, entry.ranges]),
                  );

                  return (
                    <li
                      className="mention-item search-result-item"
                      key={item.messageId}
                      data-testid="search-result-item"
                      data-message-id={item.messageId}
                      data-conversation-id={item.conversation.id}
                    >
                      <div
                        className="mention-head"
                        data-context-user-id={isWebhookAuthor(author.id) ? undefined : author.id}
                      >
                        <UserAvatar avatar={author.avatar} className="mention-avatar" />
                        <div className="mention-head-copy">
                          <div className="mention-head-line">
                            <span className="mention-author">{author.displayName}</span>
                            {isWebhookAuthor(author.id) ? (
                              <WebhookBadge authorId={author.id} />
                            ) : (
                              <span className="mention-handle">@{author.handle}</span>
                            )}
                            <span className="mention-in">in</span>
                            <a
                              className="mention-conversation-link"
                              data-testid="search-result-conversation-link"
                              href={destination.conversationHref}
                              onClick={(event) =>
                                handleLinkClick(event, destination.conversationHref)
                              }
                            >
                              {destination.conversationLabel}
                            </a>
                            <time className="mention-time" dateTime={item.message.createdAt}>
                              {formatMessageTimestamp(item.message.createdAt)}
                            </time>
                          </div>
                        </div>
                      </div>

                      {threadSummary !== null ? (
                        <a
                          className="mention-thread-context"
                          data-testid="search-result-thread-context"
                          href={threadSummary.href}
                          onClick={(event) => handleLinkClick(event, threadSummary.href)}
                        >
                          {threadSummary.label}
                        </a>
                      ) : null}

                      {item.message.body.trim().length > 0 ? (
                        <div
                          className="search-result-snippet message-body message-body--markdown mention-body"
                          data-testid="search-result-body"
                        >
                          <MarkdownExcerpt
                            body={item.message.body}
                            terms={submittedTerms}
                            mentions={item.message.mentions}
                            channelMention={item.message.channelMention}
                            currentUserId={session.user.id}
                            renderText={renderMatchedText}
                          />
                        </div>
                      ) : null}

                      {item.message.attachments.length > 0 ? (
                        <ul
                          className="search-result-attachments mention-body"
                          aria-label="Attachments"
                          data-testid="search-result-attachments"
                        >
                          {item.message.attachments.map((attachment) => (
                            <li className="search-result-attachment-chip" key={attachment.id}>
                              <PaperclipIcon size={13} />
                              <span>
                                <HighlightedText
                                  text={attachment.filename}
                                  ranges={attachmentHighlightsById.get(attachment.id) ?? []}
                                />
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      <div className="mention-actions">
                        <a
                          className="button button--ghost search-result-open"
                          data-testid="search-result-open"
                          href={destination.openHref}
                          onClick={(event) => handleLinkClick(event, destination.openHref)}
                        >
                          {destination.openLabel}
                        </a>
                      </div>
                    </li>
                  );
                })}
              </ol>

              {olderError !== null ? (
                <div className="alert alert--error" role="alert">
                  {olderError}
                </div>
              ) : null}

              {nextCursor !== null ? (
                <div className="search-pagination">
                  <button
                    type="button"
                    className="button button--ghost"
                    data-testid="search-load-older"
                    disabled={loadingOlder}
                    onClick={() => {
                      void handleLoadOlder();
                    }}
                  >
                    {loadingOlder ? "Loading older results…" : "Load older results"}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
