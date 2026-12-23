import { useEffect, useId, useRef, useState } from "react";

import type { AuthSessionResponse, CustomEmoji } from "../shared/api";
import {
  CUSTOM_EMOJI_CONTENT_TYPES,
  customEmojiImagePath,
  customEmojiText,
  validateCustomEmojiName,
} from "../shared/custom-emoji";
import { addCustomEmoji, ApiRequestError, removeCustomEmoji } from "./api";
import { Dialog } from "./ChannelSettingsDialogs";
import { EmojiPicture, useCustomEmoji, type CustomEmojiSource } from "./custom-emoji";
import { preparePicture, UnusablePictureError } from "./custom-emoji-picture";
import {
  findCustomEmoji,
  nameFromFile,
  readNameSearch,
  withEmoji,
  withoutEmoji,
} from "./custom-emoji-state";
import { useLaterList } from "./later-list";
import { useLiveResourceValue, useRetryAfterFailure } from "./use-live-resource";

/** Everyone's Custom emoji, with who added each, and where one is added or removed. */
export function CustomEmojiPage(props: {
  session: AuthSessionResponse;
  onSignedOut: () => void;
}): React.JSX.Element | null {
  const source = useCustomEmoji();
  return source === null ? null : <LoadedPage {...props} store={source.store} />;
}

function LoadedPage({
  session,
  store,
  onSignedOut,
}: {
  session: AuthSessionResponse;
  store: CustomEmojiSource["store"];
  onSignedOut: () => void;
}): React.JSX.Element {
  const { value, error, retry, change } = useLiveResourceValue(store);
  useRetryAfterFailure(store);
  const announce = useLaterList()?.announce;
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<"add" | CustomEmoji | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const search = query.trim() === "" ? "" : readNameSearch(query);
  const shown = value === null || search === null ? [] : findCustomEmoji(value, search);
  const mayRemove = ({ addedBy }: CustomEmoji): boolean =>
    addedBy.id === session.user.id || session.membership.role === "admin";

  function removed(emoji: CustomEmoji): void {
    change((set) => withoutEmoji(set, emoji.id));
    announce?.({ text: `${customEmojiText(emoji.name)} was removed.`, failed: false });
    setDialog(null);
    // Its row is gone, and the button that opened the dialog with it.
    heading.current?.focus();
  }

  return (
    <div className="custom-emoji-view" data-testid="custom-emoji-view">
      <header className="conversation-header conversation-header--stacked">
        <h2 ref={heading} tabIndex={-1}>
          Custom emoji
        </h2>
        <p className="conversation-subtitle">
          Pictures with a name, for everyone in {session.workspace.name}.
        </p>
      </header>
      <div className="page-scroll">
        <div className="page-scroll-inner">
          <div className="custom-emoji-tools">
            <input
              type="search"
              aria-label="Find by name"
              placeholder="Find by name"
              value={query}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
            />
            <button
              className="button button--primary"
              type="button"
              onClick={() => setDialog("add")}
            >
              Add emoji
            </button>
          </div>
          {error !== null ? (
            <div className="channel-list-state">
              <div className="alert alert--error" role="alert">
                {error}
              </div>
              <button className="button button--ghost" type="button" onClick={retry}>
                Try again
              </button>
            </div>
          ) : value === null ? (
            <p className="muted" role="status">
              Loading Custom emoji…
            </p>
          ) : null}
          {value === null ? null : value.list.length === 0 ? (
            <div className="conversation-empty mentions-empty">
              <p className="empty-title">No Custom emoji yet</p>
              <p className="muted">
                Add a picture and give it a name. Then anyone can react with it.
              </p>
            </div>
          ) : (
            <div>
              <p className="muted" role="status">
                {shown.length === 0
                  ? "No Custom emoji has this name."
                  : shown.length === 1
                    ? "1 emoji"
                    : `${shown.length} emoji`}
              </p>
              <ul className="custom-emoji-list" aria-label="Custom emoji">
                {shown.map((emoji) => {
                  const text = customEmojiText(emoji.name);
                  return (
                    <li key={emoji.id} className="custom-emoji-item" data-testid="custom-emoji-item">
                      <EmojiPicture src={customEmojiImagePath(emoji.id)} text="?" inLongList />
                      <span className="custom-emoji-copy">
                        <span className="custom-emoji-name">{text}</span>
                        <span className="muted">Added by {emoji.addedBy.displayName}</span>
                      </span>
                      {mayRemove(emoji) ? (
                        <button
                          className="button button--ghost"
                          type="button"
                          aria-label={`Remove ${emoji.name}`}
                          onClick={() => setDialog(emoji)}
                        >
                          Remove
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </div>
      {dialog === null ? null : dialog === "add" ? (
        <AddDialog
          onAdded={(emoji) => {
            // Without the list the others are unknown, and starting one here would say there are none.
            if (store.getSnapshot().value === null) {
              retry();
            } else {
              change((set) => withEmoji(set, emoji));
            }
            announce?.({ text: `${customEmojiText(emoji.name)} was added.`, failed: false });
            setDialog(null);
          }}
          onClose={() => setDialog(null)}
          onSignedOut={onSignedOut}
        />
      ) : (
        <RemoveDialog
          emoji={dialog}
          onRemoved={() => removed(dialog)}
          onClose={() => setDialog(null)}
          onSignedOut={onSignedOut}
        />
      )}
    </div>
  );
}

type Errors = Partial<Record<"picture" | "name" | "form", string>>;

/** What the server says is wrong, beside the field it is about. */
function serverErrors(caught: unknown): Errors {
  if (!(caught instanceof ApiRequestError)) {
    return { form: "Could not add the emoji. Please try again." };
  }
  if (caught.fields?.name !== undefined) {
    return { name: caught.fields.name };
  }
  return ["invalid_custom_emoji_image", "custom_emoji_too_large", "empty_custom_emoji"].includes(
    caught.code,
  )
    ? { picture: caught.message }
    : { form: caught.message };
}

function AddDialog({
  onAdded,
  onClose,
  onSignedOut,
}: {
  onAdded: (emoji: CustomEmoji) => void;
  onClose: () => void;
  onSignedOut: () => void;
}): React.JSX.Element {
  const id = useId();
  const [picture, setPicture] = useState<{ blob: Blob; url: string } | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const nameTyped = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => chooseButton.current?.focus(), []);
  useEffect(() => {
    if (picture !== null) {
      return () => URL.revokeObjectURL(picture.url);
    }
    return undefined;
  }, [picture]);

  const latestFile = useRef<File | null>(null);
  async function choose(file: File, suggestName: boolean): Promise<void> {
    latestFile.current = file;
    try {
      const blob = await preparePicture(file);
      if (latestFile.current !== file) {
        return;
      }
      setPicture({ blob, url: URL.createObjectURL(blob) });
      setErrors((current) => ({ name: current.name }));
      if (suggestName && !nameTyped.current) {
        setName(nameFromFile(file.name));
        setErrors({});
      }
      nameInput.current?.focus();
    } catch (caught) {
      if (latestFile.current === file) {
        setErrors((current) => ({
          name: current.name,
          picture:
            caught instanceof UnusablePictureError
              ? caught.message
              : "This file could not be read. Try another one.",
        }));
      }
    }
  }

  // The whole window takes a drop, so a near miss doesn't leave Confab to show the file.
  const chooseRef = useRef(choose);
  chooseRef.current = choose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const listeners = new AbortController();
    const { signal } = listeners;
    const hasFile = (data: DataTransfer | null): boolean => data?.types.includes("Files") === true;
    window.addEventListener(
      "dragover",
      (event) => {
        if (hasFile(event.dataTransfer)) {
          event.preventDefault();
        }
      },
      { signal },
    );
    window.addEventListener(
      "drop",
      (event) => {
        if (hasFile(event.dataTransfer)) {
          event.preventDefault();
          const file = event.dataTransfer?.files[0];
          if (file !== undefined && !busyRef.current) {
            void chooseRef.current(file, true);
          }
        }
      },
      { signal },
    );
    window.addEventListener(
      "paste",
      (event) => {
        const file = event.clipboardData?.files[0];
        if (file !== undefined && !busyRef.current) {
          event.preventDefault();
          // A copied picture is always called "image.png", which is no name to start from.
          void chooseRef.current(file, !/^image\.\w+$/.test(file.name));
        }
      },
      { signal },
    );
    return () => listeners.abort();
  }, []);

  async function submit(): Promise<void> {
    const checked = validateCustomEmojiName(name.trim());
    if (picture === null || !checked.ok) {
      setErrors({
        picture: picture === null ? "Choose a picture." : undefined,
        name: checked.ok ? undefined : checked.message,
      });
      (picture === null ? chooseButton : nameInput).current?.focus();
      return;
    }
    setBusy(true);
    setErrors({});
    try {
      onAdded((await addCustomEmoji(checked.value, picture.blob)).customEmoji);
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setBusy(false);
      setErrors(serverErrors(caught));
    }
  }

  const shownName = name.trim() === "" ? "name" : name.trim();
  return (
    <Dialog title="Add emoji" testId="add-emoji-dialog" busy={busy} onClose={onClose}>
      <form
        className="channel-topic-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="field-hint">
          Everyone in the Workspace sees the picture, its name, and that you added it.
        </p>
        {/* Not inside the field, whose inputs are as wide as the dialog. */}
        <input
          ref={fileInput}
          type="file"
          className="sr-only"
          tabIndex={-1}
          aria-label="Picture file"
          accept={CUSTOM_EMOJI_CONTENT_TYPES.join(",")}
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            // The same file can be chosen again after a mistake.
            event.target.value = "";
            if (file !== undefined) {
              void choose(file, true);
            }
          }}
        />
        <div className="field">
          <span className="field-label">
            Picture
          </span>
          <div className="custom-emoji-choose">
            <button
              ref={chooseButton}
              className="button button--ghost"
              type="button"
              disabled={busy}
              aria-describedby={`${id}-picture-${errors.picture === undefined ? "hint" : "error"}`}
              onClick={() => fileInput.current?.click()}
            >
              {picture === null ? "Choose a picture" : "Choose another"}
            </button>
            <span className="field-hint" id={`${id}-picture-hint`}>
              PNG, JPEG, WebP, or GIF. You can also drop or paste one.
            </span>
          </div>
          {errors.picture !== undefined ? (
            <p className="field-error" id={`${id}-picture-error`} role="alert">
              {errors.picture}
            </p>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor={`${id}-name`}>Name</label>
          <input
            ref={nameInput}
            id={`${id}-name`}
            type="text"
            value={name}
            disabled={busy}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="party_parrot"
            aria-invalid={errors.name !== undefined}
            aria-describedby={`${id}-name-${errors.name === undefined ? "hint" : "error"}`}
            onChange={(event) => {
              nameTyped.current = event.target.value !== "";
              setName(event.target.value);
              setErrors((current) => ({ picture: current.picture }));
            }}
          />
          {errors.name !== undefined ? (
            <p className="field-error" id={`${id}-name-error`} role="alert">
              {errors.name}
            </p>
          ) : (
            <p className="field-hint" id={`${id}-name-hint`}>
              Lowercase letters, digits, _ and -. It can’t change later.
            </p>
          )}
        </div>
        {picture !== null ? (
          <div className="custom-emoji-previews" role="group" aria-label="Preview">
            {(["light", "dark"] as const).map((side) => (
              <p
                key={side}
                className={`custom-emoji-preview custom-emoji-preview--${side}`}
                data-testid={`emoji-preview-${side}`}
              >
                Nice work <EmojiPicture src={picture.url} text={customEmojiText(shownName)} />
              </p>
            ))}
          </div>
        ) : null}
        {errors.form !== undefined ? (
          <p className="field-error" role="alert">
            {errors.form}
          </p>
        ) : null}
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button className="button button--ghost" type="button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button className="button button--primary" type="submit" disabled={busy}>
              {busy ? "Adding…" : "Add emoji"}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

function RemoveDialog({
  emoji,
  onRemoved,
  onClose,
  onSignedOut,
}: {
  emoji: CustomEmoji;
  onRemoved: () => void;
  onClose: () => void;
  onSignedOut: () => void;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const text = customEmojiText(emoji.name);

  async function remove(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await removeCustomEmoji(emoji.id);
      onRemoved();
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      // Somebody else was faster.
      if (caught instanceof ApiRequestError && caught.code === "custom_emoji_not_found") {
        onRemoved();
        return;
      }
      setBusy(false);
      setError(
        caught instanceof ApiRequestError
          ? caught.message
          : "Could not remove the emoji. Please try again.",
      );
    }
  }

  return (
    <Dialog title={`Remove ${text}?`} testId="remove-emoji-dialog" busy={busy} onClose={onClose}>
      <div className="channel-topic-form deactivate-member-form">
        <div className="deactivate-member-body">
          <p>Messages and Reactions will show {text} instead of the picture, for everyone.</p>
          {error !== null ? (
            <p className="field-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button
              ref={cancel}
              type="button"
              className="button button--ghost"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button button--primary"
              disabled={busy}
              onClick={() => void remove()}
            >
              {busy ? "Removing…" : "Remove"}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
