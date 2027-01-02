/** For how many ms `action` keeps the processor busy. Waiting for it while other tests run doesn't count. */
export function cpuTime(action: () => void): number {
  const before = process.threadCpuUsage();
  action();
  const { user, system } = process.threadCpuUsage(before);
  return (user + system) / 1_000;
}
