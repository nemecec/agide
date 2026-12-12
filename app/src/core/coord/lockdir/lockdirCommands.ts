import { z } from 'zod';
import type { CommandRegistry } from '../../commands/CommandRegistry';
import { registerTable, type CommandTable } from '../../commands/commandTable';
import type { LockdirRetryResult, LockdirState } from './lockdirState';

/** The commands of the machine lock state (0051 section 11.1), for the user's window only. */
export const LOCKDIR_COMMANDS = {
  coord_lockdir_state: {
    title: 'Machine lock state',
    description: 'Whether machine-wide locks are on; when they are off, since when and why.',
    input: z.strictObject({}),
    ui: {},
    mcp: false,
    mcpExempt: "The state of the machine locks is for the user's window.",
  },
  coord_lockdir_retry: {
    title: 'Retry the machine locks',
    description: 'Opens the lock directory of the machine again; joins a retry that runs.',
    input: z.strictObject({}),
    ui: {},
    mcp: false,
    mcpExempt: 'Only the user retries the machine locks.',
  },
} as const satisfies CommandTable;

export interface LockdirCommandPort {
  state(): LockdirState;
  retry(): Promise<LockdirRetryResult>;
}

export function registerLockdirCommands(registry: CommandRegistry, lockdir: LockdirCommandPort): () => void {
  return registerTable(registry, LOCKDIR_COMMANDS, {
    coord_lockdir_state: (): LockdirState => lockdir.state(),
    coord_lockdir_retry: (): Promise<LockdirRetryResult> => lockdir.retry(),
  });
}
