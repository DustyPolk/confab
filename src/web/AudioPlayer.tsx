/**
 * Plays a Voice message or another audio file. Nothing is loaded before
 * somebody presses play. The browser then asks the server for the parts it
 * needs, so a long file starts at once.
 */
import { useEffect, useRef, useState } from "react";

import { audioTime } from "./audio-time";
import { PauseIcon, PlayIcon } from "./Icons";

const SPEEDS = [1, 1.5, 2] as const;

/** Only one plays at a time. */
let playing: HTMLAudioElement | null = null;

/** Before a recording, which would pick it up. */
export function pauseAudio(): void {
  playing?.pause();
}

export function AudioPlayer({
  src,
  name,
  knownMs,
}: {
  /** Undefined while nothing may be asked from the server yet. */
  src: string | undefined;
  name: string;
  /** Recorded files don't hold their own length, so it comes from the server. */
  knownMs?: number;
}): React.JSX.Element {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [positionMs, setPositionMs] = useState(0);
  const [foundMs, setFoundMs] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const totalMs = knownMs ?? foundMs;

  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      audio?.pause();
      if (playing === audio) {
        playing = null;
      }
    };
  }, []);

  function fail(): void {
    setFailed(true);
    setIsPlaying(false);
  }

  /** Browsers tell a lost connection and an unknown format apart badly, so it can always be tried again. */
  function tryAgain(): void {
    setFailed(false);
    audioRef.current?.load();
    toggle();
  }

  function toggle(): void {
    const audio = audioRef.current;
    if (audio === null) {
      return;
    }
    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (playing !== audio) {
      pauseAudio();
    }
    playing = audio;
    audio.playbackRate = speed;
    audio.play().catch((error: unknown) => {
      // Pausing before it started also ends up here.
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        fail();
      }
    });
  }

  function changeSpeed(): void {
    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length] ?? 1;
    setSpeed(next);
    if (audioRef.current !== null) {
      audioRef.current.playbackRate = next;
    }
  }

  const shownMs = totalMs === null ? positionMs : Math.min(positionMs, totalMs);
  return (
    <div className="audio-player" role="group" aria-label={name}>
      <audio
        ref={audioRef}
        src={src}
        preload="none"
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onTimeUpdate={(event) => setPositionMs(event.currentTarget.currentTime * 1000)}
        onDurationChange={(event) => {
          const { duration } = event.currentTarget;
          setFoundMs(Number.isFinite(duration) ? duration * 1000 : null);
        }}
        onEnded={(event) => {
          event.currentTarget.currentTime = 0;
          setPositionMs(0);
        }}
        onError={fail}
      />
      <button
        type="button"
        className="audio-player-play"
        aria-label={failed ? "Try again" : isPlaying ? "Pause" : "Play"}
        disabled={src === undefined}
        onClick={failed ? tryAgain : toggle}
      >
        {isPlaying ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
      </button>
      {failed ? (
        <span className="audio-player-failed" role="alert">
          Could not be played. Press play to try again.
        </span>
      ) : null}
      <input
        type="range"
        className="audio-player-seek"
        aria-label="Position"
        aria-valuetext={
          totalMs === null
            ? audioTime(shownMs)
            : `${audioTime(shownMs)} of ${audioTime(totalMs)}`
        }
        min={0}
        max={totalMs ?? 0}
        step={100}
        value={shownMs}
        hidden={failed}
        disabled={totalMs === null}
        onChange={(event) => {
          const next = Number(event.target.value);
          setPositionMs(next);
          if (audioRef.current !== null) {
            audioRef.current.currentTime = next / 1000;
          }
        }}
      />
      <span className="audio-player-time">
        {totalMs === null && positionMs === 0
          ? "–:––"
          : audioTime(positionMs === 0 && totalMs !== null ? totalMs : shownMs)}
      </span>
      <button
        type="button"
        className="audio-player-speed"
        aria-label={`Speed ${speed}×`}
        title="Speed"
        onClick={changeSpeed}
      >
        {speed}×
      </button>
    </div>
  );
}
