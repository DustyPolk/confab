/**
 * Can response time tell a known address from an unknown one on the public
 * reset-request endpoint?
 *
 * An attacker can time three things: the probe's own response, the next
 * request they send once it answers, and a request they send at the same
 * moment. Each sample class is a different kind of address:
 *
 * - `known`: an active Member under every cap, so the request really creates a
 *   link and talks to the mail server. The test counts the outcomes afterwards
 *   to prove every one of these did.
 * - `capped`: an active Member whose per-address cap is spent.
 * - `unknown`: an address nobody has, the reference class.
 *
 * The samples of all classes are shuffled into one random sequence, so drift
 * and load from other test files land on all of them alike, and the class of
 * one sample says nothing about the class of the next. (Shuffling each round
 * of three on its own never puts one class twice in a row, so the leftover work
 * of one sample would slow the next sample of the other classes only.) Pauses
 * are random for the same reason: a fixed pause can line up with the work's
 * own delay. The assertion is the
 * AUC (the probability that a random sample of one class is slower than a
 * random sample of `unknown`). With no difference it is 0.5. With `n` samples
 * per class its standard deviation is sqrt((2n + 1) / (12 n^2)), 0.053 at
 * n = 60, and the band below is about 3.8 of those either side, so a correct
 * build fails a run about one time in 400 across all 18 checks. The code this
 * replaced measured 0.94 for the probe and 0.86 for a concurrent request.
 *
 * Each state of the mail server is a test file of its own, so that the three can
 * run side by side.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { completeFirstRunSetup, joinViaInvite, pollUntil, startApp, uniqueEmail, type HttpClient, type RunningApp } from "../harness";
import { startMailFixtures, type MailFixtures } from "../harness/mail-fixtures";
import { mailTo } from "../harness/received-mail";

const ROUNDS = Number(process.env.CONFAB_TIMING_ROUNDS ?? "60");
/** Wait after each sample, 30 to 90 ms, so most of a send finishes before the next sample starts. */
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30 + Math.random() * 60));
/**
 * Requests each known Member gets, under the default per-address cap of three,
 * so every one of them sends. Many distinct Members keep the cap at its default.
 */
const PROBES_PER_MEMBER = 2;
const PER_ADDRESS_CAP = 3;
const BAND = { low: 0.3, high: 0.7 } as const;

type SampleClass = "known" | "capped" | "unknown";
type Observable = "probe" | "next" | "concurrent";
const CLASSES: readonly SampleClass[] = ["known", "capped", "unknown"];
const OBSERVABLES: readonly Observable[] = ["probe", "next", "concurrent"];

/** Mann-Whitney AUC: the chance that a value from `a` exceeds one from `b`, ties counting half. */
function auc(a: readonly number[], b: readonly number[]): number {
  let wins = 0;
  for (const x of a) {
    for (const y of b) {
      wins += x > y ? 1 : x === y ? 0.5 : 0;
    }
  }
  return wins / (a.length * b.length);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [out[index], out[other]] = [out[other] as T, out[index] as T];
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface Scenario {
  /** What the test title and the report call this mail server. */
  readonly label: string;
  /** App env for this mail server state. */
  readonly env: (fixtures: MailFixtures) => Record<string, string>;
  /** The log line every known request's send ends with. */
  readonly sendResult: string;
}

/** Declares the timing test for one state of the mail server. */
export function describeResetRequestTiming(scenario: Scenario): void {
  describe("reset request timing", () => {
    let fixtures: MailFixtures;
    let app: RunningApp | undefined;

    beforeAll(async () => {
      fixtures = await startMailFixtures();
    }, 60_000);

    afterAll(async () => {
      await app?.stop();
      await fixtures?.stop();
    });

    it(`does not tell a known address from an unknown one, with ${scenario.label}`, async () => {
      const running = await startApp({
        env: {
          ...scenario.env(fixtures),
          PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX: "100000",
          PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX: "100000",
          PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX: String(PER_ADDRESS_CAP),
          ADMIN_INVITE_RATE_LIMIT_MAX: "100000",
          INVITE_ACCEPT_RATE_LIMIT_MAX: "100000",
        },
        mail: { trustedCaPem: fixtures.pki.caPem },
      });
      app = running;
      const setup = await completeFirstRunSetup(running, {
        workspaceName: "Timing Workspace",
        email: "admin-timing@example.test",
        handle: "admin-timing",
        displayName: "Tim Admin",
        password: "correct-horse-battery",
      });
      const memberCount = Math.ceil(ROUNDS * 2 / PROBES_PER_MEMBER) + 1;
      const members: string[] = [];
      for (let index = 0; index < memberCount; index += 1) {
        members.push((await joinViaInvite(running, setup.client, { email: uniqueEmail(`timing${String(index)}`) })).email);
      }
      const capped = members.pop() as string;
      // Each known probe names a Member who still has budget.
      const knownQueue = members.flatMap((email) => Array.from({ length: PROBES_PER_MEMBER }, () => email));

      const visitor: HttpClient = running.client();
      let requests = 0;
      const timed = async (email: string): Promise<number> => {
        requests += 1;
        const startedAt = performance.now();
        const response = await visitor.post("/api/password-resets/request", { json: { email } });
        const elapsed = performance.now() - startedAt;
        expect(response.status).toBe(202);
        return elapsed;
      };
      const addressFor = (sampleClass: SampleClass): string =>
        sampleClass === "known" ? (knownQueue.shift() ?? "") : sampleClass === "capped" ? capped : uniqueEmail("nobody");

      // Warm the isolate and the connection, then spend the capped Member's budget.
      for (let index = 0; index < 20; index += 1) {
        await timed(uniqueEmail("warm"));
      }
      for (let index = 0; index < PER_ADDRESS_CAP; index += 1) {
        await timed(capped);
      }
      const warmSends = PER_ADDRESS_CAP;
      await sleep(1_000);

      const samples = Object.fromEntries(
        CLASSES.map((sampleClass) => [sampleClass, { probe: [] as number[], next: [] as number[], concurrent: [] as number[] }]),
      ) as Record<SampleClass, Record<Observable, number[]>>;
      const sequential = shuffled(Array.from({ length: ROUNDS }, () => CLASSES).flat());
      const concurrent = shuffled(Array.from({ length: ROUNDS }, () => CLASSES).flat());
      for (let index = 0; index < sequential.length; index += 1) {
        const sampleClass = sequential[index] as SampleClass;
        samples[sampleClass].probe.push(await timed(addressFor(sampleClass)));
        samples[sampleClass].next.push(await timed(uniqueEmail("next")));
        await pause();
        const concurrentClass = concurrent[index] as SampleClass;
        const probe = timed(addressFor(concurrentClass));
        await new Promise((resolve) => setImmediate(resolve));
        const alongside = timed(uniqueEmail("concurrent"));
        samples[concurrentClass].concurrent.push((await Promise.all([probe, alongside]))[1]);
        await pause();
      }

      // Every known probe did the work the test claims to time.
      const probesPerClass = ROUNDS * 2;
      const count = (pattern: string): number => running.logs.combined.text.split(pattern).length - 1;
      // The work starts up to 500 ms after each answer, so wait for every request's outcome line.
      await pollUntil(() => (count('"event":"password_reset_request"') >= requests ? true : undefined), {
        timeoutMs: 30_000,
        description: "an outcome for every request",
      });
      await pollUntil(() => (count(`"purpose":"password_reset","result":"${scenario.sendResult}"`) >= warmSends + probesPerClass ? true : undefined), {
        timeoutMs: 30_000,
        description: `a "${scenario.sendResult}" send for every known probe`,
      });
      expect(count('"outcome":"link_created"')).toBe(warmSends + probesPerClass);
      expect(count('"outcome":"rate_limited"')).toBe(probesPerClass);
      expect(count('"outcome":"no_send_capacity"')).toBe(0);
      if (scenario.sendResult === "sent") {
        const delivered = members.reduce((sum, email) => sum + mailTo(fixtures.smtp, email).filter((mail) => mail.subject.startsWith("Reset")).length, 0);
        expect(delivered).toBe(probesPerClass);
      }

      const report: string[] = [];
      const failures: string[] = [];
      for (const sampleClass of ["known", "capped"] as const) {
        for (const observable of OBSERVABLES) {
          const value = auc(samples[sampleClass][observable], samples.unknown[observable]);
          report.push(
            `${sampleClass} ${observable} AUC ${value.toFixed(3)} (median ${median(samples[sampleClass][observable]).toFixed(3)} ms vs ${median(samples.unknown[observable]).toFixed(3)} ms)`,
          );
          if (value < BAND.low || value > BAND.high) {
            failures.push(`${sampleClass} ${observable} AUC ${value.toFixed(3)}`);
          }
        }
      }
      console.log(`[timing] ${scenario.label}, n=${String(ROUNDS)} per class and observable: ${report.join("; ")}`);
      expect(failures, `AUC outside [${String(BAND.low)}, ${String(BAND.high)}]`).toEqual([]);
    }, 300_000);
  });
}
