import { useState } from "react";

import type { LinkPreview } from "../shared/api";
import { linkHost, linkPreviewPicturePath } from "../shared/link-preview";
import { actionErrorMessage, removeLinkPreview } from "./api";
import { useConnection } from "./connection";
import { CloseIcon } from "./Icons";

const PICTURE_MAX_HEIGHT = 220;

/** Known before the picture loads, so that the Messages around it don't move. */
const shownSize = ({ width, height }: { width: number; height: number }): React.CSSProperties => ({
  width: Math.min(width, (width / height) * PICTURE_MAX_HEIGHT),
  aspectRatio: `${String(width)} / ${String(height)}`,
});

/** What the page behind a Message's link says about itself. Its author can take it off for everyone. */
export function LinkPreviewCard({
  messageId,
  preview,
  removable,
}: {
  messageId: string;
  preview: LinkPreview;
  removable: boolean;
}): React.JSX.Element {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pictureFailed, setPictureFailed] = useState(false);
  // The browser asks for an image at once, so it waits here until the server said who is signed in.
  const { opened, serverReached } = useConnection();
  const host = linkHost(preview.url);

  // The card goes when the server tells every tab, this one too.
  const remove = async (): Promise<void> => {
    setRemoving(true);
    setError(null);
    try {
      await removeLinkPreview(messageId);
    } catch (cause) {
      setError(actionErrorMessage(cause, "Could not remove the preview. Please try again."));
      setRemoving(false);
    }
  };

  return (
    <div
      className={`link-preview${removable ? " link-preview--removable" : ""}`}
      data-testid="link-preview"
    >
      <a
        className="link-preview-link"
        href={preview.url}
        target="_blank"
        rel="noopener noreferrer nofollow"
      >
        <span className="link-preview-host">{host}</span>
        {preview.title !== null ? (
          <span className="link-preview-title">{preview.title}</span>
        ) : null}
        {preview.description !== null ? (
          <span className="link-preview-description">{preview.description}</span>
        ) : null}
        {preview.picture !== null && !pictureFailed ? (
          <img
            className="link-preview-picture"
            src={opened ? linkPreviewPicturePath(preview.id) : undefined}
            style={shownSize(preview.picture)}
            alt=""
            loading="lazy"
            onError={() => {
              setPictureFailed(true);
            }}
          />
        ) : null}
      </a>
      {removable ? (
        <button
          type="button"
          className="link-preview-remove"
          aria-label={`Remove preview of ${host}`}
          title="Remove preview"
          disabled={removing || !serverReached}
          onClick={() => {
            void remove();
          }}
        >
          <CloseIcon size={14} />
        </button>
      ) : null}
      {error !== null ? (
        <p className="message-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
