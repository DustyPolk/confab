/**
 * Records a Voice message with the microphone. What was recorded goes to the
 * composer as an Attachment, so it can be heard before it is sent.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { mediaTypeOf, VOICE_MESSAGE_MAX_MS } from "../shared/attachments";
import { pausePlayback } from "./playback";

/** The first that the browser can record. Every browser plays MP4, so it comes first. */
const FORMATS = [
  { mimeType: "audio/mp4;codecs=mp4a.40.2", extension: "m4a" },
  { mimeType: "audio/mp4", extension: "m4a" },
  { mimeType: "audio/webm;codecs=opus", extension: "webm" },
  { mimeType: "audio/ogg;codecs=opus", extension: "ogg" },
] as const;

const SPEECH_BITS_PER_SECOND = 64_000;

export type VoiceRecorderState =
  | { readonly status: "idle" }
  /** The browser asks for the microphone. */
  | { readonly status: "asking" }
  | { readonly status: "recording"; readonly elapsedMs: number };

export interface VoiceRecorder {
  readonly state: VoiceRecorderState;
  readonly error: string | null;
  start(): void;
  /** Ends the recording and hands it over. */
  finish(): void;
  /** Ends it and throws it away. */
  cancel(): void;
}

interface Session {
  kept: boolean;
  stop(): void;
}

function microphoneProblem(error: unknown): string {
  switch (error instanceof DOMException ? error.name : "") {
    case "NotAllowedError":
      return "Confab may not use the microphone. Allow it in your browser’s settings for this site, then try again.";
    case "NotFoundError":
      return "No microphone was found.";
    case "NotReadableError":
      return "The microphone can’t be used now. Another app may be using it.";
    default:
      return "Could not record. Please try again.";
  }
}

/** Browsers offer the microphone only over HTTPS and on localhost. */
export function canRecordVoice(): boolean {
  return (
    typeof MediaRecorder !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    FORMATS.some(({ mimeType }) => MediaRecorder.isTypeSupported(mimeType))
  );
}

/** Changing `resetKey`, such as by opening another Conversation, throws a recording away. */
export function useVoiceRecorder(
  resetKey: string,
  onRecorded: (file: File, durationMs: number) => void,
): VoiceRecorder {
  const [state, setState] = useState<VoiceRecorderState>({ status: "idle" });
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;

  const end = useCallback((kept: boolean): void => {
    const session = sessionRef.current;
    if (session !== null) {
      session.kept = kept;
      session.stop();
    }
  }, []);
  const cancel = useCallback((): void => end(false), [end]);

  const start = useCallback(async (): Promise<void> => {
    const format = FORMATS.find(({ mimeType }) => MediaRecorder.isTypeSupported(mimeType));
    if (sessionRef.current !== null || format === undefined) {
      return;
    }
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    const session: Session = { kept: false, stop: () => close() };
    /** Gives the microphone back, so the browser stops showing that it is on. */
    const close = (): void => {
      clearInterval(timer);
      stream?.getTracks().forEach((track) => track.stop());
      if (sessionRef.current === session) {
        sessionRef.current = null;
        setState({ status: "idle" });
      }
    };
    sessionRef.current = session;
    pausePlayback();
    setError(null);
    setState({ status: "asking" });
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (sessionRef.current !== session) {
        close();
        return;
      }
      const recorder = new MediaRecorder(stream, {
        mimeType: format.mimeType,
        audioBitsPerSecond: SPEECH_BITS_PER_SECOND,
      });
      const chunks: Blob[] = [];
      let startedAt = performance.now();
      const elapsed = (): number =>
        Math.min(VOICE_MESSAGE_MAX_MS, Math.max(1, Math.round(performance.now() - startedAt)));
      let durationMs = 0;
      session.stop = () => {
        if (recorder.state !== "inactive") {
          durationMs = elapsed();
          recorder.stop();
        }
      };
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onstart = () => {
        startedAt = performance.now();
      };
      recorder.onerror = () => {
        session.kept = false;
        durationMs = elapsed();
        setError("The recording failed. Please try again.");
      };
      // Also when the microphone goes away, such as by unplugging it or a phone call.
      recorder.onstop = () => {
        const kept = session.kept || (durationMs === 0 && sessionRef.current === session);
        durationMs ||= elapsed();
        close();
        const type = mediaTypeOf(recorder.mimeType) || mediaTypeOf(format.mimeType);
        const file = new File(chunks, `Voice message.${format.extension}`, { type });
        if (kept && file.size > 0) {
          onRecordedRef.current(file, durationMs);
        }
      };
      recorder.start();
      setState({ status: "recording", elapsedMs: 0 });
      timer = setInterval(() => {
        const elapsedMs = elapsed();
        setState({ status: "recording", elapsedMs });
        if (elapsedMs >= VOICE_MESSAGE_MAX_MS) {
          end(true);
        }
      }, 250);
    } catch (caught) {
      const current = sessionRef.current === session;
      close();
      if (current) {
        setError(microphoneProblem(caught));
      }
    }
  }, [end]);

  useEffect(() => {
    setError(null);
    return cancel;
  }, [resetKey, cancel]);

  return {
    state,
    error,
    start: useCallback(() => void start(), [start]),
    finish: useCallback(() => end(true), [end]),
    cancel,
  };
}
