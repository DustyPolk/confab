import { useEffect, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ChannelVisibility,
  ConversationSummary,
} from "../shared/api";
import { validateCreateChannelInput } from "../shared/validation";
import { ApiRequestError, createChannel, fetchChannels, joinChannel } from "./api";
import { HOME_PATH, channelPath, handleSpaLinkClick } from "./router";

interface ChannelDirectoryPageProps {
  session: AuthSessionResponse;
  /** The Member's own Channels, which are kept up to date. */
  joinedChannels: readonly ChannelSummary[];
  /** Resolves to why it did not work, or null. */
  onRestore: (channelId: string) => Promise<string | null>;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

/**
 * Public Channel directory: lists discoverable public Channels (including
 * `#general`) with joined state and join affordances, and lets any active
 * Member create a public or private Channel with a unique lowercase slug.
 * Archived Channels have their own list, where their members can restore them.
 * A private Channel appears only there, and only to its members. Visibility is
 * fixed at creation: there are no delete, owner, or Channel-role controls.
 */
export function ChannelDirectoryPage({
  session,
  joinedChannels,
  onRestore,
  onRefreshConversations,
  onNavigate,
  onSignedOut,
}: ChannelDirectoryPageProps): React.JSX.Element {
  const [channels, setChannels] = useState<ChannelSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [listAttempt, setListAttempt] = useState(0);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);

  const [slug, setSlug] = useState("");
  const [visibility, setVisibility] = useState<ChannelVisibility>("public");
  const [slugError, setSlugError] = useState<string | undefined>(undefined);
  const [visibilityError, setVisibilityError] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const slugInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setChannels(null);
    setListError(null);

    async function load(): Promise<void> {
      try {
        const result = await fetchChannels(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setChannels(result.channels);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setListError(error.message);
          return;
        }
        setListError("Could not load Channels. Please try again.");
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [listAttempt, onSignedOut]);

  async function handleCreate(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (creating) {
      return;
    }
    const validation = validateCreateChannelInput({ slug, visibility });
    if (!validation.ok) {
      setSlugError(validation.fields.slug);
      setVisibilityError(validation.fields.visibility);
      setFormError(null);
      if (validation.fields.slug !== undefined) {
        slugInputRef.current?.focus();
      }
      return;
    }

    setCreating(true);
    setSlugError(undefined);
    setVisibilityError(undefined);
    setFormError(null);
    setJoinError(null);
    try {
      const result = await createChannel(validation.values);
      await onRefreshConversations();
      onNavigate(channelPath(result.channel.slug));
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        if (error.fields?.slug !== undefined) {
          setSlugError(error.fields.slug);
          slugInputRef.current?.focus();
          return;
        }
        if (error.fields?.visibility !== undefined) {
          setVisibilityError(error.fields.visibility);
          return;
        }
        setFormError(error.message);
        return;
      }
      setFormError("Could not create the Channel. Please try again.");
    } finally {
      setCreating(false);
    }
  }

  async function handleJoin(channel: ChannelSummary): Promise<void> {
    if (joiningId !== null) {
      return;
    }
    setJoiningId(channel.id);
    setJoinError(null);
    try {
      const result = await joinChannel(channel.id);
      setChannels((current) =>
        current === null
          ? current
          : current.map((entry) => (entry.id === result.channel.id ? result.channel : entry)),
      );
      await onRefreshConversations();
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setJoinError(error.message);
        if (error.status === 403 || error.status === 404) {
          setListAttempt((attempt) => attempt + 1);
        }
        return;
      }
      setJoinError("Could not join the Channel. Please try again.");
    } finally {
      setJoiningId(null);
    }
  }

  async function handleRestore(channel: ChannelSummary): Promise<void> {
    setRestoringId(channel.id);
    setRestoreError(await onRestore(channel.id));
    setRestoringId(null);
  }

  const mine = new Map(joinedChannels.map((channel) => [channel.id, channel]));
  const publicChannels = channels?.map((channel) => mine.get(channel.id) ?? channel) ?? [];
  const active = publicChannels.filter(({ archivedAt }) => archivedAt === null);
  const archived = [
    ...publicChannels,
    ...joinedChannels.filter(({ visibility }) => visibility === "private"),
  ]
    .filter(({ archivedAt }) => archivedAt !== null)
    .sort((a, b) => a.slug.localeCompare(b.slug));

  function handleNavClick(event: React.MouseEvent<HTMLAnchorElement>, path: string): void {
    handleSpaLinkClick(event, path, onNavigate);
  }

  function renderCard(channel: ChannelSummary): React.JSX.Element {
    const href = channel.isGeneral ? HOME_PATH : channelPath(channel.slug);
    return (
      <li className="channel-card" key={channel.id}>
        <div className="channel-card-main">
          <div className="channel-card-head">
            <p className="channel-card-slug">#{channel.slug}</p>
            <span
              className={`visibility-badge visibility-badge--${channel.visibility}`}
            >
              {channel.isGeneral
                ? "Default"
                : channel.visibility === "public"
                  ? "Public"
                  : "Private"}
            </span>
            <span
              className={
                channel.joined
                  ? "channel-card-state channel-card-state--joined"
                  : "channel-card-state"
              }
            >
              {channel.joined ? "Joined" : "Not joined"}
            </span>
          </div>
          <p className="channel-card-meta">
            {channel.isGeneral
              ? `The shared Channel for everyone in ${session.workspace.name}.`
              : channel.joined
                ? `You are a member of this ${channel.visibility} Channel.`
                : "Public Channel — join to see its Members and Messages."}
          </p>
        </div>
        <div className="channel-card-actions">
          {channel.joined ? (
            <a
              className="button button--ghost"
              href={href}
              aria-label={`Open #${channel.slug}`}
              onClick={(event) => handleNavClick(event, href)}
            >
              Open
            </a>
          ) : (
            <button
              className="button button--ghost"
              type="button"
              aria-label={`Join #${channel.slug}`}
              disabled={joiningId !== null}
              onClick={() => {
                void handleJoin(channel);
              }}
            >
              {joiningId === channel.id ? "Joining…" : "Join"}
            </button>
          )}
          {channel.joined && channel.archivedAt !== null ? (
            <button
              className="button button--ghost"
              type="button"
              aria-label={`Restore #${channel.slug}`}
              disabled={restoringId !== null}
              onClick={() => {
                void handleRestore(channel);
              }}
            >
              {restoringId === channel.id ? "Restoring…" : "Restore"}
            </button>
          ) : null}
        </div>
      </li>
    );
  }

  return (
    <div className="directory-view">
      <header className="conversation-header conversation-header--stacked">
        <h2>Channel directory</h2>
        <p className="conversation-subtitle">
          Discover public Channels in {session.workspace.name} and create a new one. Private
          Channels are visible only to their Members.
        </p>
      </header>

      <div className="page-scroll">
        <div className="page-scroll-inner">

      <section className="channel-section" aria-labelledby="create-channel-heading">
        <h3 id="create-channel-heading">Create a Channel</h3>
        <form
          className="channel-form"
          noValidate
          aria-busy={creating}
          onSubmit={(event) => {
            void handleCreate(event);
          }}
        >
          {formError !== null ? (
            <div className="alert alert--error" role="alert">
              {formError}
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="channel-slug">Channel name</label>
            <input
              id="channel-slug"
              ref={slugInputRef}
              name="slug"
              type="text"
              value={slug}
              onChange={(event) => {
                setSlug(event.target.value);
                setSlugError(undefined);
                setFormError(null);
              }}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="e.g. project-updates"
              disabled={creating}
              aria-invalid={slugError !== undefined ? true : undefined}
              aria-describedby={
                slugError !== undefined ? "channel-slug-error" : "channel-slug-hint"
              }
            />
            <p className="field-hint" id="channel-slug-hint">
              Lowercase letters, digits, and hyphens only; 1–50 characters. This becomes the
              Channel&apos;s #slug. Its members can rename it later.
            </p>
            {slugError !== undefined ? (
              <p className="field-error" id="channel-slug-error">
                {slugError}
              </p>
            ) : null}
          </div>
          <fieldset className="radio-fieldset">
            <legend>Visibility</legend>
            <label className="radio-option">
              <input
                type="radio"
                name="visibility"
                value="public"
                checked={visibility === "public"}
                onChange={() => {
                  setVisibility("public");
                  setVisibilityError(undefined);
                  setFormError(null);
                }}
                disabled={creating}
              />
              <span className="radio-option-copy">
                <span className="radio-option-title">Public</span>
                <span className="radio-option-hint">
                  Anyone in the Workspace can find and join this Channel.
                </span>
              </span>
            </label>
            <label className="radio-option">
              <input
                type="radio"
                name="visibility"
                value="private"
                checked={visibility === "private"}
                onChange={() => {
                  setVisibility("private");
                  setVisibilityError(undefined);
                  setFormError(null);
                }}
                disabled={creating}
              />
              <span className="radio-option-copy">
                <span className="radio-option-title">Private</span>
                <span className="radio-option-hint">
                  Only Members can see this Channel and manage its membership.
                </span>
              </span>
            </label>
            <p className="field-hint">Visibility cannot be changed after creation.</p>
            {visibilityError !== undefined ? (
              <p className="field-error">{visibilityError}</p>
            ) : null}
          </fieldset>
          <div className="form-actions">
            <button className="button button--primary" type="submit" disabled={creating}>
              {creating ? "Creating…" : "Create Channel"}
            </button>
          </div>
        </form>
      </section>

      <section className="channel-section" aria-labelledby="channel-directory-heading">
        <h3 id="channel-directory-heading">Public Channels</h3>
        {joinError !== null ? (
          <div className="alert alert--error" role="alert">
            {joinError}
          </div>
        ) : null}
        {listError !== null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              {listError}
            </div>
            <button
              className="button button--ghost"
              type="button"
              onClick={() => setListAttempt((attempt) => attempt + 1)}
            >
              Try again
            </button>
          </div>
        ) : channels === null ? (
          <p className="muted" role="status">
            Loading Channels…
          </p>
        ) : active.length === 0 ? (
          <p className="muted">No public Channels yet.</p>
        ) : (
          <ul className="channel-card-list">
            {active.map(renderCard)}
          </ul>
        )}
      </section>

      {archived.length > 0 ? (
        <section className="channel-section" aria-labelledby="archived-channels-heading">
          <h3 id="archived-channels-heading">Archived</h3>
          <p className="muted">
            Read-only. Any member of an archived Channel can restore it.
          </p>
          {restoreError !== null ? (
            <div className="alert alert--error" role="alert">
              {restoreError}
            </div>
          ) : null}
          <ul className="channel-card-list">{archived.map(renderCard)}</ul>
        </section>
      ) : null}
        </div>
      </div>
    </div>
  );
}
