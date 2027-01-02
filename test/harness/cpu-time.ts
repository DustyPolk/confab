interface CpuUsage {
  user: number;
  system: number;
}

/** The web tests use this file too, and their type check doesn't know Node. */
declare const process: { threadCpuUsage(before?: CpuUsage): CpuUsage };

/** For how many ms `action` keeps the processor busy. Waiting for it while other tests run doesn't count. */
export function cpuTime(action: () => void): number {
  const before = process.threadCpuUsage();
  action();
  const { user, system } = process.threadCpuUsage(before);
  return (user + system) / 1_000;
}
