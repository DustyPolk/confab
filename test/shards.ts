import path from "node:path";

import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Seconds that each test file of 6 s or more takes on a CI runner. Vitest gives
 * every shard the same number of files, so without this one shard can get most
 * of the slow ones, and every pull request waits for it. A wrong or missing
 * number only makes the shards less even.
 */
export const SLOW_FILES: Readonly<Record<string, number>> = {
  "test/unit/restore-process.test.ts": 59,
  "test/unit/security-fanout-audit.test.ts": 50,
  "test/integration/password-reset-email.test.ts": 40,
  "test/unit/web/note-updates.test.ts": 35,
  "test/integration/password-reset-timing-login-refused.test.ts": 34,
  "test/integration/password-reset-timing.test.ts": 34,
  "test/integration/scheduled-messages.test.ts": 34,
  "test/integration/reminders.test.ts": 32,
  "test/unit/search-index-differential-1.test.ts": 32,
  "test/integration/password-reset-timing-unreachable.test.ts": 30,
  "test/integration/realtime.test.ts": 27,
  "test/integration/invite-email.test.ts": 26,
  "test/integration/sessions.test.ts": 26,
  "test/unit/search-index-differential-2.test.ts": 26,
  "test/unit/search-index-differential-3.test.ts": 26,
  "test/unit/search-index-unindexed.test.ts": 24,
  "test/integration/mail-config.test.ts": 23,
  "test/integration/push.test.ts": 23,
  "test/integration/backup-contract.test.ts": 21,
  "test/integration/bot-examples.test.ts": 21,
  "test/integration/security-setup-token-rotation.test.ts": 20,
  "test/unit/search-index-authorization.test.ts": 20,
  "test/integration/attachments.test.ts": 18,
  "test/unit/note-merge.test.ts": 15,
  "test/integration/auth.test.ts": 13,
  "test/integration/security-auth-audit.test.ts": 13,
  "test/integration/avatars.test.ts": 12,
  "test/integration/invites.test.ts": 11,
  "test/integration/link-previews.test.ts": 11,
  "test/integration/two-factor.test.ts": 11,
  "test/unit/security-fanout-audience.test.ts": 11,
  "test/unit/thread-lookups.test.ts": 10,
  "test/integration/password-resets.test.ts": 9,
  "test/integration/bots.test.ts": 8,
  "test/integration/reactions.test.ts": 8,
  "test/unit/fanout-reads.test.ts": 8,
  "test/integration/channels.test.ts": 7,
  "test/integration/dms.test.ts": 7,
  "test/integration/messages.test.ts": 7,
  "test/integration/member-administration.test.ts": 6,
  "test/integration/profile.test.ts": 6,
  "test/integration/security-authz-audit.test.ts": 6,
  "test/integration/setup.test.ts": 6,
  "test/integration/threads.test.ts": 6,
};

/** For a file that is not listed, what those take on average. */
const secondsOf = (file: string): number => SLOW_FILES[file] ?? (file.startsWith("test/unit/") ? 0.4 : 2.4);

/** The slowest files first, and by name when they are as slow, so every runner gets the same order. */
const slowestFirst = (left: string, right: string): number =>
  secondsOf(right) - secondsOf(left) || (left < right ? -1 : left > right ? 1 : 0);

/** Splits the files into `count` shards: each file, slowest first, goes to the shard with the least to do. */
export function splitIntoShards(files: readonly string[], count: number): string[][] {
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], seconds: 0 }));
  for (const file of [...files].sort(slowestFirst)) {
    const shard = shards.reduce((least, other) => (other.seconds < least.seconds ? other : least));
    shard.files.push(file);
    shard.seconds += secondsOf(file);
  }
  return shards.map((shard) => shard.files);
}

/** Runs a fair share of the files in each shard, and the slowest first, so that none is left for the end. */
export class EvenShards extends BaseSequencer {
  private name(spec: TestSpecification): string {
    return path.relative(this.ctx.config.root, spec.moduleId).split(path.sep).join("/");
  }

  override async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const mine = new Set(splitIntoShards(specs.map((spec) => this.name(spec)), count)[index - 1]);
    return specs.filter((spec) => mine.has(this.name(spec)));
  }

  override async sort(specs: TestSpecification[]): Promise<TestSpecification[]> {
    return [...specs].sort((left, right) => slowestFirst(this.name(left), this.name(right)));
  }
}
