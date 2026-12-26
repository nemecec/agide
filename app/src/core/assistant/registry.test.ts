import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../store/index';
import { InMemoryTreeService } from '../tree/index';
import { AssistantRegistry } from './registry';

let db: Database;
let tree: InMemoryTreeService;
beforeEach(() => {
  db = openStore(':memory:');
  tree = new InMemoryTreeService();
});
afterEach(() => {
  vi.useRealTimers();
});

const registryOf = (): AssistantRegistry => new AssistantRegistry({ db, tree });

describe('AssistantRegistry', () => {
  it('makes a session the current one once its row stands', () => {
    vi.useFakeTimers({ now: new Date('2026-12-25T10:00:00.000Z') });
    const registry = registryOf();
    expect(registry.current, 'no session has begun').toBeUndefined();
    expect(registry.folderId, 'no folder without a session').toBeUndefined();
    registry.begin('s1', 'f1');
    expect(registry.current, 'the session that has begun').toBe('s1');
    expect(registry.folderId, 'the folder of its row').toBe('f1');
    expect(registry.sessions(), 'the row').toEqual([{ sessionId: 's1', folderId: 'f1', startedAt: '2026-12-25T10:00:00.000Z' }]);
  });

  it('keeps the current session when the row of the next one cannot be written', () => {
    const registry = registryOf();
    registry.begin('s1', 'f1');
    registry.begin('s2', 'f2');
    expect(() => registry.begin('s1', 'f3'), 'a session that has a row').toThrow();
    expect(registry.current, 'the current session after the failure').toBe('s2');
    expect(registry.folderId, 'its folder').toBe('f2');
  });

  it('refuses another case of an existing id before changing its row or current session', () => {
    const registry = registryOf();
    registry.begin('Abc-1', 'f1');
    registry.begin('s2', 'f2');
    expect(registry.isAssistantSession('aBC-1'), 'the id in another case').toBe(true);
    expect(() => registry.begin('aBC-1', 'f3'), 'a duplicate with another case').toThrow();
    expect(registry.current, 'the current session after refusal').toBe('s2');
    expect(registry.sessions().map((row) => row.folderId), 'the original rows').toEqual(['f1', 'f2']);
  });

  it('keeps its current session and known ids when writing a row fails', () => {
    const registry = registryOf();
    registry.begin('s1', 'f1');
    db.close();
    expect(() => registry.begin('s2', 'f2'), 'writing to a closed database').toThrow();
    expect(registry.current, 'the session whose row was written').toBe('s1');
    expect(registry.isAssistantSession('S1'), 'the stored id after database closure').toBe(true);
    expect(registry.isAssistantSession('s2'), 'the failed write adds no id').toBe(false);
  });

  it('knows the sessions of earlier app processes and has no current one after a restart', () => {
    registryOf().begin('s1', 'f1');
    const restarted = registryOf();
    expect(restarted.isAssistantSession('s1'), 'a session of the earlier process').toBe(true);
    expect(restarted.isAssistantSession('S1'), 'its id in another case').toBe(true);
    expect(restarted.isAssistantSession('s2'), 'a session the module never started').toBe(false);
    expect(restarted.current, 'no current session').toBeUndefined();
    expect(restarted.folderId, 'no current folder').toBeUndefined();
  });

  it('ends the current session only by its own id and keeps the row', () => {
    const registry = registryOf();
    registry.begin('s1', 'f1');
    registry.clear('s2');
    expect(registry.current, 'after a clear of another session').toBe('s1');
    registry.clear('s1');
    expect(registry.current, 'after its own clear').toBeUndefined();
    expect(registry.isAssistantSession('s1'), 'the row stays').toBe(true);
  });

  it('counts a retired session as an assistant session', () => {
    vi.useFakeTimers({ now: new Date('2026-12-25T10:00:00.000Z') });
    const registry = registryOf();
    registry.begin('s1', 'f1');
    registry.setLeaf('s1', 'l1');
    vi.setSystemTime(new Date('2026-12-25T11:00:00.000Z'));
    registry.retire('s1');
    expect(registry.isAssistantSession('S1'), 'a retired session in another case').toBe(true);
    expect(registryOf().isAssistantSession('S1'), 'a retired row after a restart').toBe(true);
    expect(registry.sessions(), 'its row').toEqual([
      { sessionId: 's1', folderId: 'f1', leafId: 'l1', startedAt: '2026-12-25T10:00:00.000Z', retiredAt: '2026-12-25T11:00:00.000Z' },
    ]);
  });

  it('answers for the leaf of an assistant session and for no other node', () => {
    const registry = registryOf();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Assistant' });
    const leaf = (surfaceType: string, surfaceId: string) => tree.createLeaf({ titleSource: 'user', title: 'Leaf', parentId: folder.id, surfaceType, surfaceId }).id;
    registry.begin('s1', folder.id);
    const orphan = leaf('claude-session', 's1');
    expect(registryOf().isAssistantLeaf(orphan), 'restart identifies a leaf without a row pointer').toBe(true);
    expect(registry.sessions()[0]?.leafId, 'row has no pointer').toBeUndefined();
    expect(registry.isAssistantLeaf(orphan), 'the leaf of the session').toBe(true);
    expect(registry.isAssistantLeaf(leaf('claude-session', 's2')), 'the leaf of another session').toBe(false);
    expect(registry.isAssistantLeaf(leaf('browser-tab', 's1')), 'a leaf of another surface type with the same surface id').toBe(false);
    expect(registry.isAssistantLeaf(folder.id), 'the folder').toBe(false);
    expect(registry.isAssistantLeaf('missing'), 'an unknown id').toBe(false);
  });

  it('names each folder of its rows once', () => {
    const registry = registryOf();
    registry.begin('s1', 'f1');
    registry.begin('s2', 'f1');
    registry.begin('s3', 'f2');
    expect([...registry.folderIds()].sort(), 'the folders without repeats').toEqual(['f1', 'f2']);
  });
});
