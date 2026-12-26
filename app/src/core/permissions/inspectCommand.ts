import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runGate } from './gateRun';
import type { GateFile } from './types';

/**
 * The `PreToolUse` hook command (0028 section 3): the gate file path and the payload text in, the hook output
 * out. With an `inboxDir` in the gate file (the `inbox-dir` transport) it writes the payload with its decision into
 * that directory through a temporary file and a rename, so the app never reads a half-written file. Without one (the
 * `http` transport, 0043 section 4.1) it only decides: the app computes the record from the payload it received.
 * Returns the hook's stdout. A missing path or a payload that is not a `PreToolUse` event leaves the decision to the
 * mode and the static ask rules; a record that cannot be written does not.
 */
export function inspectCommand(gatePath: string | undefined, readPayload: () => string): string {
  if (gatePath === undefined) return '';
  const gate = JSON.parse(readFileSync(gatePath, 'utf8')) as GateFile;
  const run = runGate(readPayload(), gate);
  if (run === undefined) return '';
  if (typeof gate.inboxDir !== 'string') return run.stdout;
  const file = join(gate.inboxDir, `tmp-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(file, JSON.stringify(run.record), { mode: 0o600, flag: 'wx' });
    renameSync(file, `${file}.json`);
  } catch {
    // The decision holds without its record.
  }
  return run.stdout;
}
