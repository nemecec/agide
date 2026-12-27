import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { MemoryClaudeFs } from '../../claudefs';
import type { SourceHandlerDeps } from './types';

export function fixture(now?: number) {
  if (now !== undefined) {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
  }
  const fs = new MemoryClaudeFs();
  const home = '/fixture';
  const cli = join(home, '.claude');
  const swap = join(home, '.claude-swap-backup');
  const email = createHash('sha256').update(randomUUID()).digest('hex').slice(0, 12) + '@' + 'example.invalid';
  const accountUuid = randomUUID().replace(/^./, 'a');
  const profile = join(swap, 'sessions', email);
  const desktop = join(swap, 'desktop', 'desk');
  const account = { emailAddress: email, organizationName: 'group', accountUuid, unrelated: email };
  const id = randomUUID().replace(/^./, 'b');
  const put = (path: string, text: string) => {
    fs.ensureDir(dirname(path));
    fs.writeReplace(path, Buffer.from(text), 0o600);
  };
  const transcript = (root: string, records: unknown[], sessionId = id) => {
    const path = join(root, 'projects', 'project', sessionId + '.jsonl');
    put(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    return path;
  };
  const metadata = (value: object, key = id) => put(join(desktop, 'claude-code-sessions', accountUuid, 'org', 'local_' + key + '.json'), JSON.stringify(value));
  const deps: SourceHandlerDeps = {
    fs, home, importsDir: '/app/imports', profileFolders: () => [{ profileId: 'other', path: profile }],
    chooseDirectory: vi.fn(async () => undefined), importedIds: () => new Map(),
    profileId: 'target', ownFolder: () => cli,
    target: () => ({ loginEmail: 'different', refusesDirectory: () => undefined }), sessionMembership: () => () => false,
  };
  return { deps, fs, home, cli, swap, profile, desktop, account, accountUuid, email, id, put, transcript, metadata };
}
