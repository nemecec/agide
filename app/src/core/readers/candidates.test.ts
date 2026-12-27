import { expect, it, vi } from 'vitest';
import { openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { readerCandidates } from './candidates';
it('keeps named order, excludes sealed subtrees, and caps defaults', () => {
  const db = openStore(':memory:'); const tree = new SqliteTreeService(db);
  try {
    const a = tree.createFolder({ title: 'A\nline', titleSource: 'user' }); const b = tree.createFolder({ title: 'B'.repeat(90), titleSource: 'user' });
    const sealed = tree.createFolder({ title: 'Assistant', titleSource: 'app' }); const access = tree.seal(sealed.id, 'assistant'); const inside = access.createFolder({ title: 'inside', titleSource: 'app', parentId: sealed.id });
    const handle = { takesFolder: (id: string) => id === a.id || id === b.id };
    expect(readerCandidates({ question: 'locate', phrase: 'find' }, tree, handle).candidates.map(c => c.id), 'sealed subtree excluded').toEqual([a.id, b.id]);
    expect(readerCandidates({ question: 'triage', candidates: [b.id, a.id] }, tree, handle).candidates.map(c => c.id), 'named order preserved').toEqual([b.id, a.id]);
    expect(() => readerCandidates({ question: 'triage', candidates: [sealed.id] }, tree, handle), 'refused folder rejected').toThrow('Invalid');
    expect(readerCandidates({ question: 'locate', phrase: 'find', candidates: [b.id, a.id] }, tree, handle).candidates.map(c => c.id), 'named nodes outside the sealed folder').toEqual([b.id, a.id]);
    for (const id of [sealed.id, inside.id]) expect(() => readerCandidates({ question: 'locate', phrase: 'find', candidates: [a.id, id] }, tree, handle), 'a named node of the sealed folder').toThrow(expect.objectContaining({ code: 'invalid_input' }));
    for (let i = 0; i < 301; i++) tree.createFolder({ title: String(i), titleSource: 'app' });
    const result = readerCandidates({ question: 'locate' }, tree, handle);
    expect(result.truncated, 'default list cap reported').toBe(true); expect(result.candidates, 'default candidates bounded').toHaveLength(300);
    expect(result.candidates[1]!.title.length, 'title cap applied').toBeLessThanOrEqual(80);
  } finally { db.close(); }
});

it('lists the tree once and reports a shortened title', () => {
  const db = openStore(':memory:'); const tree = new SqliteTreeService(db);
  try {
    tree.createFolder({ title: 'A'.repeat(90), titleSource: 'user' });
    const list = vi.spyOn(tree, 'list');
    const result = readerCandidates({ question: 'locate', phrase: 'find' }, tree, { takesFolder: () => true });
    expect(list, 'one candidate selection reads one tree snapshot').toHaveBeenCalledTimes(1);
    expect(result.truncated, 'a shortened title marks the result truncated').toBe(true);
    expect(result.candidates[0]!.title.length, 'candidate title fits the cap').toBeLessThanOrEqual(80);
  } finally { db.close(); }
});
