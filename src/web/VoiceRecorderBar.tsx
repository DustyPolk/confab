import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { VOICE_MESSAGE_MAX_MS } from "../shared/attachments";
import { audioTime } from "./audio-time";
import { MicrophoneIcon } from "./Icons";
import { isTouchPrimary } from "./touch";
import { canRecordVoice, type VoiceRecorder } from "./use-voice-recorder";

/** Starts a Voice message. Not shown where the browser can't record. */
export function VoiceMessageButton({
  recorder,
  disabled,
}: {
  recorder: VoiceRecorder;
  disabled: boolean;
}): React.JSX.Element | null {
  if (!canRecordVoice()) {
    return null;
  }
  return (
    <button
      type="button"
      className="composer-tool-btn"
      aria-label="Record voice message"
      title="Record voice message"
      disabled={disabled || recorder.state.status !== "idle"}
      onClick={recorder.start}
    >
      <MicrophoneIcon size={16} />
    </button>
  );
}

/**
 * Shown in the composer while a Voice message is recorded. When the composer goes away, as in a
 * Channel that is archived, nothing is left to stop the recording with, so that ends it.
 */
export function VoiceRecorderBar({
  recorder,
  textareaRef,
}: {
  recorder: VoiceRecorder;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}): React.JSX.Element | null {
  const { state, error, cancel } = recorder;
  useEffect(() => cancel, [cancel]);
  if (state.status !== "idle") {
    return <RecordingControls recorder={recorder} textareaRef={textareaRef} />;
  }
  return error === null ? null : (
    <p className="field-error voice-recorder" role="alert">
      {error}
    </p>
  );
}

function RecordingControls({
  recorder: { state, cancel, finish },
  textareaRef,
}: {
  recorder: VoiceRecorder;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}): React.JSX.Element {
  const barRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const recording = state.status === "recording";

  // The microphone button lost the focus when it was disabled. Somebody who typed on in the meantime keeps it.
  useLayoutEffect(() => {
    if (recording && (document.activeElement === null || document.activeElement === document.body)) {
      doneRef.current?.focus();
    }
  }, [recording]);
  useLayoutEffect(() => {
    const bar = barRef.current;
    return () => {
      if (bar?.contains(document.activeElement) === true && !isTouchPrimary()) {
        textareaRef.current?.focus({ preventScroll: true });
      }
    };
  }, [textareaRef]);

  return (
    <div
      ref={barRef}
      className="voice-recorder"
      role="group"
      aria-label="Voice message"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          cancel();
        }
      }}
    >
      <span className="voice-recorder-status" role="status">
        <span
          className={`voice-recorder-dot${recording ? " voice-recorder-dot--on" : ""}`}
          aria-hidden="true"
        />
        {recording ? "Recording" : "Waiting for the microphone…"}
      </span>
      {recording ? (
        <span className="voice-recorder-time">
          {audioTime(state.elapsedMs)} / {audioTime(VOICE_MESSAGE_MAX_MS)}
        </span>
      ) : null}
      <span className="voice-recorder-actions">
        <button type="button" className="button button--ghost" onClick={cancel}>
          Cancel
        </button>
        {recording ? (
          <button type="button" className="button button--primary" ref={doneRef} onClick={finish}>
            Done
          </button>
        ) : null}
      </span>
    </div>
  );
}
