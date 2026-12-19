// Mergeable log-bucketed latency histogram: ~1% relative precision from 1 µs
// to hours, serialisable as a plain object so generator processes can send it
// over IPC and the summariser can merge runs.
const GROWTH = Math.log(1.01);

export class Histogram {
  constructor(buckets = {}) {
    this.buckets = new Map(Object.entries(buckets).map(([key, count]) => [Number(key), count]));
    this.count = 0;
    for (const count of this.buckets.values()) {
      this.count += count;
    }
  }

  record(ms) {
    const micros = Math.max(1, ms * 1000);
    const key = Math.floor(Math.log(micros) / GROWTH);
    this.buckets.set(key, (this.buckets.get(key) ?? 0) + 1);
    this.count += 1;
  }

  merge(other) {
    for (const [key, count] of other.buckets) {
      this.buckets.set(key, (this.buckets.get(key) ?? 0) + count);
    }
    this.count += other.count;
    return this;
  }

  /** Value in ms at quantile q (0..1); the bucket's upper bound, so never optimistic. */
  quantile(q) {
    if (this.count === 0) {
      return null;
    }
    const target = Math.max(1, Math.ceil(q * this.count));
    let seen = 0;
    for (const key of [...this.buckets.keys()].sort((a, b) => a - b)) {
      seen += this.buckets.get(key);
      if (seen >= target) {
        return Math.exp((key + 1) * GROWTH) / 1000;
      }
    }
    return null;
  }

  countAbove(ms) {
    const limit = Math.floor(Math.log(Math.max(1, ms * 1000)) / GROWTH);
    let total = 0;
    for (const [key, count] of this.buckets) {
      if (key >= limit) {
        total += count;
      }
    }
    return total;
  }

  summary() {
    const round = (value) => (value === null ? null : Math.round(value * 100) / 100);
    return {
      n: this.count,
      p50: round(this.quantile(0.5)),
      p95: round(this.quantile(0.95)),
      p99: round(this.quantile(0.99)),
      max: round(this.quantile(1)),
    };
  }

  toJSON() {
    return Object.fromEntries(this.buckets);
  }
}

/** Merges a { name: bucketsObject } map into a { name: Histogram } map. */
export function mergeHistogramMaps(target, source) {
  for (const [name, buckets] of Object.entries(source)) {
    const histogram = buckets instanceof Histogram ? buckets : new Histogram(buckets);
    if (target[name] === undefined) {
      target[name] = new Histogram();
    }
    target[name].merge(histogram);
  }
  return target;
}
