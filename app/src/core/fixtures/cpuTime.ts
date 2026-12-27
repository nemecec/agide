/**
 * Milliseconds of processor time that this process has taken, with its compiler and garbage collection threads. Other work on the
 * machine adds little to it. Coverage and a busy virtual machine add more, so a limit on it leaves several times what the code takes.
 */
export function cpuMilliseconds(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}
