// The limits the speed check enforces. docs/performance.md explains them and
// holds the runs that the allowances come from. Change both together.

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
    reopen: { limit: 90, allowance: 20 },
    switch: { limit: 11, allowance: 5 },
    send: { limit: 17, allowance: 5 },
    type: { limit: 5, allowance: 5 },
  },
  "slow phone": {
    reopen: { limit: 226, allowance: 90 },
    switch: { limit: 43, allowance: 35 },
    send: { limit: 44, allowance: 40 },
    type: { limit: 22, allowance: 15 },
  },
};

/** Exact, because they don't depend on how fast the machine is. */
export const COUNT_LIMITS: Record<"reopen" | "switch", { requests: number; steps: number }> = {
  reopen: { requests: 2, steps: 0 },
  switch: { requests: 0, steps: 0 },
};
