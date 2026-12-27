import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAppEventBus } from '../../core/events/index';
import { removeTempDirs, tempDir } from '../../core/fixtures/tempTrees';
import { TranscriptDirectories } from '../../core/session/TranscriptDirectories';
import { openStore } from '../../core/store/index';
import { init } from './readers';

const captured = vi.hoisted(() => ({ claudeDir: undefined as ((id: string) => string | undefined) | undefined }));
vi.mock('../../core/readers', () => ({
  SqliteReaderService: class { async dispose() {} },
  createFetchMaterial: (deps: { claudeDir: (id: string) => string | undefined }) => { captured.claudeDir = deps.claudeDir; },
  createReaderHandlers: () => ({}),
  registerReaderCommands: () => () => {},
  readerEnv: () => ({}),
  ghExec: () => { throw new Error('Unexpected process'); },
}));
afterEach(removeTempDirs);

it('uses the recorded launch for assistant transcript material', async () => {
  const dataDir = tempDir('reader-roots');
  const db = openStore(':memory:');
  const directories = new TranscriptDirectories(db);
  directories.record('launched', join(dataDir, 'launch'));
  directories.record('remote', undefined);
  const handle = init({ db, dataDir, events: createAppEventBus() } as never, {
    profile: { id: 'default', settings: () => ({ claudeConfig: { mode: 'directory', path: join(dataDir, 'current') }, isolation: { provider: 'local' } }) },
    proposals: { connectReaders: () => {} },
  } as never);
  try {
    expect(captured.claudeDir?.('launched')).toBe(join(dataDir, 'launch'));
    expect(captured.claudeDir?.('remote')).toBeUndefined();
    expect(captured.claudeDir?.('legacy')).toBe(join(dataDir, 'current'));
  } finally { await handle.dispose?.(); db.close(); }
});
