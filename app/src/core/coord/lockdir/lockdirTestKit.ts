import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { MachineIdentity } from '../machineLocks';
import { SqliteMachineLocks, type MachineLocksReportKind } from './SqliteMachineLocks';

/**
 * Lock directories of the tests: each in a temporary folder of its own, with the instances that stand for profile processes in
 * this one process. `abandon` closes an instance's connections, as the death of its process does.
 */
export class LockdirKit {
  private readonly roots: string[] = [];
  private readonly instances: SqliteMachineLocks[] = [];

  directory(): string {
    const root = mkdtempSync(join(tmpdir(), 'agide-lockdir-'));
    this.roots.push(root);
    return join(root, 'coord');
  }

  /** The messages that the instances gave to `onError`. */
  readonly errors: string[] = [];
  /** The kind of each message, in the same order. */
  readonly kinds: MachineLocksReportKind[] = [];
  /** How often the instances called `onRecover`. */
  recoveries = 0;

  instance(directory: string, identity: Partial<MachineIdentity> & { readonly profileId: string }): SqliteMachineLocks {
    const locks = SqliteMachineLocks.open({
      directory,
      identity: { instanceId: randomUUID(), pid: process.pid, ...identity },
      onError: (message, kind) => {
        this.errors.push(message);
        this.kinds.push(kind);
      },
      onRecover: () => void this.recoveries++,
    });
    this.instances.push(locks);
    return locks;
  }

  /** Closes every instance and removes the temporary folders. */
  cleanUp(): void {
    for (const locks of this.instances.splice(0)) locks.abandon();
    for (const root of this.roots.splice(0)) rmSync(root, { recursive: true, force: true });
    this.errors.splice(0);
    this.kinds.splice(0);
    this.recoveries = 0;
  }
}

/** A child node process that runs a script after it loads the lock directory from its source; it prints lines the test waits for. */
export interface ChildProcess {
  readonly pid: number;
  readonly lines: string[];
  /** Resolves when the child prints the line; rejects when it exits first. */
  line(wanted: string): Promise<void>;
  /** Writes a line to the child's standard input. */
  send(line: string): void;
  /** Sends a signal to the child's own pid, never to a group. */
  signal(signal: NodeJS.Signals): void;
  kill(): void;
  readonly exited: Promise<number | null>;
}

export function startChild(script: string): ChildProcess {
  const source = pathToFileURL(join(import.meta.dirname, 'SqliteMachineLocks.ts')).href;
  const code = `import { SqliteMachineLocks } from ${JSON.stringify(source)};\n${script}`;
  const proc = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines: string[] = [];
  const waiters: { wanted: string; resolve: () => void; reject: (error: Error) => void }[] = [];
  let buffer = '';
  let errors = '';
  proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      lines.push(line);
      for (const waiter of waiters.filter((entry) => entry.wanted === line)) waiter.resolve();
    }
  });
  proc.stderr.setEncoding('utf8').on('data', (chunk: string) => (errors += chunk));
  const exited = new Promise<number | null>((resolve) =>
    proc.on('exit', (code) => {
      for (const waiter of waiters) waiter.reject(new Error(`the child exited with ${code}: ${errors}`));
      resolve(code);
    }),
  );
  return {
    pid: proc.pid ?? 0,
    lines,
    line: (wanted) => (lines.includes(wanted) ? Promise.resolve() : new Promise((resolve, reject) => waiters.push({ wanted, resolve, reject }))),
    send: (line) => void proc.stdin.write(`${line}\n`),
    signal: (signal) => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
    },
    kill: () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    },
    exited,
  };
}
