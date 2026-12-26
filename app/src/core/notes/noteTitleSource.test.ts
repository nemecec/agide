import { expect, it, onTestFinished } from 'vitest';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { InMemoryNoteService } from './InMemoryNoteService';
import { SqliteNoteService } from './SqliteNoteService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { extractMdastFacts } from './mdastFacts';
import { DEFAULT_NOTES_SETTINGS } from './settings';

it.each(['memory', 'sqlite'])('%s keeps sources through create, restore and heading edits', async kind => {
  const db = openStore(':memory:');
  const tree = kind === 'sqlite' ? new SqliteTreeService(db) : new InMemoryTreeService();
  const inbox = kind === 'sqlite' ? new SqliteInboxService(db, tree) : undefined;
  const options = { db, tree, files: new InMemoryNoteFiles(), extract: extractMdastFacts, settings: () => DEFAULT_NOTES_SETTINGS };
  const notes = kind === 'sqlite' ? new SqliteNoteService(options) : new InMemoryNoteService(options);
  onTestFinished(() => { notes.dispose(); inbox?.dispose(); db.close(); });
  const folderId = tree.createFolder({ title: 'Notes', titleSource: 'user' }).id;
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folderId, surfaceType: 'claude-session', surfaceId: 's1' });
  const agent = { kind: 'agent', sessionId: 's1', folderId } as const;
  const ui = { kind: 'ui' } as const;
  for (const caller of [ui, agent]) {
    const note = notes.create({ folderId, title: 'Given', body: 'text' }, caller);
    expect(tree.get(note.nodeId)?.titleSource).toBe(caller.kind === 'ui' ? 'user' : 'agent');
    notes.removeLeaves([note.nodeId], agent);
    const copy = notes.recoverable()[0]!;
    const restored = notes.restore(copy.id);
    expect(tree.get(restored.note.nodeId)?.titleSource).toBe('unknown');
    const heading = notes.create({ folderId, body: '# First\n# Second' }, caller);
    expect(tree.get(heading.nodeId)?.titleSource).toBe('external');
    tree.rename(heading.nodeId, 'First', 'user');
    if (caller.kind === 'ui') await notes.save(heading.id, '# Second', heading.revision);
    else {
      notes.setAgentWrites(heading.id, 'apply');
      notes.read(heading.id, {}, agent);
      await notes.change(heading.id, { kind: 'edit', baseRevision: heading.revision, changes: [{ oldText: '# First\n', newText: '' }] }, agent, 'apply');
    }
    expect(tree.get(heading.nodeId)).toMatchObject({ title: 'Second', titleSource: 'external' });
  }
});
