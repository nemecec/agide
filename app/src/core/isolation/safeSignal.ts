/**
 * Every signal the app sends to a process on the host goes through here. `kill(2)` gives three numbers a meaning that no
 * caller intends: 0 is the caller's own process group, 1 is launchd, and -1 is every process the user may signal, so a
 * group signal `-pid` with a pid of 1 ends the whole desktop session. Only an integer above 1 names one process or the
 * leader of one group.
 */
export function isProcessId(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 1;
}

function send(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Sends `signal` to one process. A number that does not name one process sends nothing; a process that is gone is ignored. */
export function signalProcess(pid: number, signal: NodeJS.Signals): void {
  if (isProcessId(pid)) send(pid, signal);
}

/** Sends `signal` to the process group that `leader` leads. A number that does not name a process sends nothing. */
export function signalProcessGroup(leader: number, signal: NodeJS.Signals): void {
  if (isProcessId(leader)) send(-leader, signal);
}
