import { afterEach, expect, it, vi } from 'vitest';
const probe = vi.hoisted(() => ({
  prune: vi.fn(), subscribe: vi.fn(() => () => {}), dispose: vi.fn(), drain: vi.fn(async () => {}),
  checkAll: vi.fn(async () => {}), start: vi.fn(), stop: vi.fn(),
}));
vi.mock('../../core/notes/SqliteNoteService', () => ({ SqliteNoteService: class {
  prune = probe.prune; subscribe = probe.subscribe; dispose = probe.dispose; drain = probe.drain;
} }));
vi.mock('../../core/notes/NoteFileWatcher', () => ({ NoteFileWatcher: class {
  start = probe.start; checkAll = probe.checkAll; dispose = probe.stop;
} }));
vi.mock('../../core/notes/noteAccess', () => ({ registerNoteAccess: () => ({ dispose() {} }) }));
vi.mock('../../core/notes/createNoteHandlers', () => ({ createNoteHandlers: () => ({}) }));
vi.mock('../../core/notes/commands', () => ({ registerNoteCommands: () => () => {} }));
vi.mock('./refusedRootsLayout', () => ({ layoutOf: () => ({ home: '/made-up', protectedPaths: [], fileNoteDirs: [] }) }));
import { init, type NotesDeps } from './notes';
import type { ModuleContext } from '../context';
afterEach(() => vi.clearAllMocks());
it('checks files at startup and waits for pending writes before disposing notes', async () => {
  let release!: () => void;
  probe.drain.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const handle = init({ dataDir: '/made-up', events: { emit() {} } } as unknown as ModuleContext, {
    removal: { add: () => () => {} }, sessions: { subscribe: () => () => {} },
  } as unknown as NotesDeps);
  expect(probe.checkAll, 'startup reconciles existing file notes').toHaveBeenCalledOnce();
  const closing = handle.dispose?.();
  await vi.waitFor(() => expect(probe.drain, 'shutdown starts draining writes').toHaveBeenCalledOnce());
  expect(probe.dispose, 'service remains alive while a write is pending').not.toHaveBeenCalled();
  release(); await closing;
  expect(probe.dispose, 'service closes after pending writes').toHaveBeenCalledOnce();
});
