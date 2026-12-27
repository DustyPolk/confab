/**
 * Plays a video Attachment in the Message, with the browser's own controls: they have full screen,
 * AirPlay, and captions, and people know them. The box keeps one size, so nothing moves when a video loads.
 *
 * Until somebody presses play, the browser asks only for what it needs to show the length and the first
 * picture, and only once the video is on screen. That picture is then kept (video-picture.ts).
 */
import { useCallback, useEffect, useRef, useState } from "react";

import type { Attachment } from "../shared/api";
import { attachmentDownloadPath } from "../shared/attachments";
import { useConnection } from "./connection";
import { claimPlayback, releasePlayback } from "./playback";
import { keepPicture, keptPicture, pictureOf } from "./video-picture";

/** An iPhone shows no picture before play, unless it is sent to a moment after the start. */
const FIRST_PICTURE_SECONDS = 0.001;
/** Somebody who moved a video further than this wants to be there. */
const AT_THE_START_SECONDS = 0.05;

export function AttachmentVideo({
  attachment,
  caption,
  downloadCard,
}: {
  attachment: Attachment;
  caption: React.ReactNode;
  /** Shown when the video can't be played. */
  downloadCard: React.ReactNode;
}): React.JSX.Element {
  // Nothing is asked before the server said who is signed in.
  const { opened } = useConnection();
  const boxRef = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(false);
  const [picture, setPicture] = useState(() => keptPicture(attachment));
  const takingRef = useRef(false);
  // `startAt` is part of the address, and a new address stops the video. So it changes only when the video fails, and
  // when its picture was taken before anybody played it: a browser shows a picture only for a video that is at its start.
  const [{ failed, startAt }, setPlayer] = useState({
    failed: false,
    startAt: picture === undefined ? FIRST_PICTURE_SECONDS : 0,
  });

  // The Message can come again from the server, as another object.
  useEffect(() => {
    if (picture !== undefined) {
      keepPicture(attachment, picture);
    }
  }, [attachment, picture]);

  useEffect(() => {
    const box = boxRef.current;
    if (box === null) {
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const videoRef = useCallback((video: HTMLVideoElement | null) => () => releasePlayback(video), []);

  /** Browsers differ in when they can draw the first picture, so this is tried at each step of loading. */
  async function takePicture(video: HTMLVideoElement): Promise<void> {
    const untouched = (): boolean =>
      video.paused && video.played.length === 0 && !video.seeking && video.currentTime < AT_THE_START_SECONDS;
    if (picture !== undefined || takingRef.current || !untouched()) {
      return;
    }
    takingRef.current = true;
    const taken = await pictureOf(video).catch(() => null);
    takingRef.current = false;
    if (taken !== null && untouched()) {
      setPicture(taken);
      setPlayer({ failed: false, startAt: 0 });
    }
  }

  function fail(video: HTMLVideoElement): void {
    const stoppedAt = video.currentTime;
    setPlayer((player) => ({ failed: true, startAt: stoppedAt === 0 ? player.startAt : stoppedAt }));
  }

  if (failed) {
    return (
      <div className="attachment-video-error" data-testid="attachment-video-error">
        <p className="muted" role="alert">
          This video could not be played. The connection may be lost, or this browser can’t show this kind of
          video.
        </p>
        {downloadCard}
        <button className="button button--ghost" type="button" onClick={() => setPlayer({ failed: false, startAt })}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <figure ref={boxRef} className="attachment-video" data-testid="attachment-video">
      <video
        ref={videoRef}
        className="attachment-video-element"
        src={opened && seen ? `${attachmentDownloadPath(attachment.id)}${startAt === 0 ? "" : `#t=${startAt}`}` : undefined}
        poster={picture}
        aria-label={attachment.filename}
        controls
        playsInline
        preload="metadata"
        onPlay={(event) => claimPlayback(event.currentTarget)}
        onLoadedData={(event) => {
          // Some browsers play only the sound of a kind of video that they don't know.
          if (event.currentTarget.videoWidth === 0) {
            fail(event.currentTarget);
          } else {
            void takePicture(event.currentTarget);
          }
        }}
        onSeeked={(event) => void takePicture(event.currentTarget)}
        onCanPlay={(event) => void takePicture(event.currentTarget)}
        onError={(event) => fail(event.currentTarget)}
      />
      {caption}
    </figure>
  );
}
