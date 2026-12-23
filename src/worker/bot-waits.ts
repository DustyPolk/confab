/**
 * The bots that wait for new Messages, in memory. A restart forgets them, and each asks again.
 * Each bot has one place here: its newest request ends the one before.
 */
export class BotWaits {
  private readonly waits = new Map<string, () => void>();

  /**
   * Takes the bot's place. Do this before looking for Messages, so that one posted in between still
   * ends the wait.
   */
  start(botId: string, waitMs: number): BotWait {
    this.waits.get(botId)?.();
    const deadline = Date.now() + waitMs;
    let woken = false;
    let resolveNext: (() => void) | undefined;
    const wake = () => {
      woken = true;
      resolveNext?.();
    };
    this.waits.set(botId, wake);
    const isCurrent = () => this.waits.get(botId) === wake;
    return {
      next: async () => {
        const left = deadline - Date.now();
        if (!woken && left > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, left);
            resolveNext = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        const more = woken && isCurrent() && Date.now() < deadline;
        woken = false;
        return more;
      },
      end: () => {
        if (isCurrent()) {
          this.waits.delete(botId);
        }
      },
    };
  }

  /** Wakes the ones among `findBots()` that wait. Nobody waiting costs nothing. */
  wake(findBots: () => readonly string[]): void {
    if (this.waits.size > 0) {
      for (const botId of findBots()) {
        this.waits.get(botId)?.();
      }
    }
  }
}

export interface BotWait {
  /** Resolves to true once there is news for the bot, and to false when time is up or a newer request came. */
  next(): Promise<boolean>;
  end(): void;
}
