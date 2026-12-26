import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export interface HeldTurn {
  /** The step of a prompt at which the agent waits. */
  readonly step: string;
  /** Lets the agent go on with the steps after it. */
  readonly release: () => void;
}

/** A step that holds an agent until the test releases it: no time ends the turn, so a test acts on a working agent however slow the machine is. */
export function heldTurn(): HeldTurn {
  const dir = mkdtempSync(join(tmpdir(), 'held-turn-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'go on');
  return { step: `/until ${file}`, release: () => writeFileSync(file, '') };
}
