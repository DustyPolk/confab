/** What is playing in this tab, sound or video. Only one plays at a time. */
let playing: HTMLMediaElement | null = null;

/** Before a recording, which would pick it up. */
export function pausePlayback(): void {
  playing?.pause();
}

/** Call when an element starts: whatever played before pauses. */
export function claimPlayback(element: HTMLMediaElement): void {
  if (playing !== element) {
    pausePlayback();
  }
  playing = element;
}

/** Call when an element goes away. */
export function releasePlayback(element: HTMLMediaElement | null): void {
  element?.pause();
  if (playing === element) {
    playing = null;
  }
}
