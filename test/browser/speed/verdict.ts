/** One measured journey and what it may be at most. */
export interface Measurement {
  name: string;
  unit: "ms" | "requests" | "steps";
  result: number;
  limit: number;
  /** How far a time may be over its limit, because times vary from run to run. Counts get 0. */
  allowance: number;
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  const [low, high] = [sorted[Math.ceil(middle) - 1], sorted[Math.floor(middle)]];
  return low === undefined || high === undefined ? Number.NaN : (low + high) / 2;
}

/** One sentence for each measurement that fails, and none when all pass. */
export function failures(measurements: readonly Measurement[]): string[] {
  return measurements.flatMap(({ name, unit, result, limit, allowance }) => {
    if (!Number.isFinite(result)) {
      return [`${name}: no result, limit ${limit} ${unit}`];
    }
    const measured = `${name}: ${Math.round(result * 10) / 10} ${unit}`;
    if (result > limit + allowance) {
      const slack = allowance > 0 ? ` (allowance ${allowance} ${unit})` : "";
      return [`${measured}, over the limit of ${limit} ${unit}${slack}`];
    }
    // Counts are exact. Left alone, a limit that is too high would let the next change undo this one.
    if (unit !== "ms" && result < limit) {
      return [`${measured}, better than the limit of ${limit} ${unit}. Lower the limit to ${result}.`];
    }
    return [];
  });
}
