// The limits the speed check enforces. docs/performance.md explains them and
// holds the runs that the allowances come from. Change both together.
//
// PROVISIONAL: the times come from a development machine, not from the CI runner.

export interface TimeLimit {
  /** The median, in ms, when the limit was last set. */
  limit: number;
  /** How far over the limit a run's median may be. */
  allowance: number;
}

export type Journey = "reopen" | "switch" | "send" | "type";
export type Device = "laptop" | "slow phone";

export const TIME_LIMITS: Record<Device, Record<Journey, TimeLimit>> = {
  laptop: {
    reopen: { limit: 354, allowance: 20 },
    switch: { limit: 95, allowance: 20 },
    send: { limit: 21, allowance: 10 },
    type: { limit: 8, allowance: 10 },
  },
  "slow phone": {
    reopen: { limit: 944, allowance: 275 },
    switch: { limit: 335, allowance: 125 },
    send: { limit: 79, allowance: 30 },
    type: { limit: 44, allowance: 25 },
  },
};

/** Exact, because they don't depend on how fast the machine is. */
export const COUNT_LIMITS: Record<"reopen" | "switch", { requests: number; steps: number }> = {
  reopen: { requests: 2, steps: 0 },
  switch: { requests: 0, steps: 0 },
};
