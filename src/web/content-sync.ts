/**
 * The part of keeping an open Whiteboard or Note in step with the server that
 * does not depend on what is in it: one exchange at a time, paced while someone
 * edits, and repeated after a failure that may pass.
 */
import { ApiRequestError, isChannelArchived } from "./transport";

/** Pause between two saves while someone draws or writes. */
export const SAVE_INTERVAL_MS = 400;
const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 30_000;

export type SyncStatus =
  | { kind: "saved" }
  | { kind: "saving" }
  /** The last attempt failed in a way that may pass, and will be repeated. */
  | { kind: "retrying" }
  /** The server will not take the content as it is, or the Channel is archived. */
  | { kind: "refused"; message: string };

export interface ContentSyncOptions {
  onStatus: (status: SyncStatus) => void;
  /** The session ended, or the content is gone or closed to this Member. */
  onLost: (error: ApiRequestError) => void;
}

export abstract class ContentSync {
  /** The version that the editor has caught up with. */
  protected version: number;
  protected announcedVersion: number;
  protected stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  private retryMs = FIRST_RETRY_MS;

  constructor(
    private readonly events: ContentSyncOptions,
    version: number,
  ) {
    this.version = version;
    this.announcedVersion = version;
  }

  /** Whether the editor holds edits that the server has not confirmed. */
  abstract hasUnsavedChanges(): boolean;

  /** Sends what is unsaved, then fetches what is missing. */
  protected abstract exchange(): Promise<void>;

  /** Sends what is left without waiting for the answer. */
  protected abstract sendRemaining(): void;

  /** Call when an event announces a version of this content. */
  versionAnnounced(version: number): void {
    this.announcedVersion = Math.max(this.announcedVersion, version);
    if (this.announcedVersion > this.version) {
      this.runNow();
    }
  }

  /** Call when an archived Channel is back: what it refused is sent again. */
  restored(): void {
    this.runNow();
  }

  /** Sends what is left and stops. */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.halt();
    this.sendRemaining();
  }

  /** Stops without sending anything. */
  protected halt(): void {
    this.stopped = true;
    this.clearTimer();
  }

  protected changed(): void {
    this.schedule(SAVE_INTERVAL_MS);
  }

  protected runNow(): void {
    this.clearTimer();
    void this.run();
  }

  /** Notes the version that a save led to. */
  protected savedAs(version: number): void {
    this.announcedVersion = Math.max(this.announcedVersion, version);
    // One step ahead is this save. A larger step means others made changes as well.
    if (version === this.version + 1) {
      this.version = version;
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.timer !== null) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delayMs);
  }

  /** One exchange at a time, so answers cannot overtake each other. */
  private async run(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.again = false;
    let retry = false;
    try {
      await this.exchange();
      this.retryMs = FIRST_RETRY_MS;
    } catch (caught) {
      retry = this.handleFailure(caught);
    }
    this.running = false;
    if (retry) {
      this.clearTimer();
      this.schedule(this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS);
    } else if (this.again) {
      this.schedule(0);
    }
  }

  /** Returns whether to try again. */
  protected handleFailure(caught: unknown): boolean {
    if (this.stopped) {
      return false;
    }
    if (caught instanceof ApiRequestError) {
      if ([401, 403, 404].includes(caught.status)) {
        this.halt();
        this.events.onLost(caught);
        return false;
      }
      if (caught.status === 413 || caught.status === 422 || isChannelArchived(caught)) {
        this.events.onStatus({
          kind: "refused",
          message: Object.values(caught.fields ?? {})[0] ?? caught.message,
        });
        return false;
      }
    } else {
      console.error("Sync failed.", caught);
    }
    this.events.onStatus({ kind: "retrying" });
    return true;
  }
}
