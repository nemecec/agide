import { expect, it } from 'vitest';
import { openStore } from '../store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { AssistantRegistry } from './registry';
import { assistantScopeGuard } from './scopeGuard';
it.each(['row', 'seal'])('keeps the assistant scope closed through %s after clearing current', (source) => {
  const db = openStore(':memory:');
  try {
    const tree = source === 'row' ? new InMemoryTreeService() : new SqliteTreeService(db);
    const folder = tree.createFolder({ title: 'Assistant', titleSource: 'app' });
    const child = tree.createFolder({ parentId: folder.id, title: 'Child', titleSource: 'app' });
    const outside = tree.createFolder({ title: 'Outside', titleSource: 'user' });
    const leaf = tree.createLeaf({ parentId: outside.id, title: 'Assistant', titleSource: 'app', surfaceType: 'claude-session', surfaceId: 'assistant-session' });
    const registry = new AssistantRegistry({ db, tree });
    registry.begin('assistant-session', source === 'row' ? folder.id : 'missing-folder'); registry.clear('assistant-session');
    if (source === 'seal') db.prepare("UPDATE tree_nodes SET sealed_by = 'assistant' WHERE id = ?").run(folder.id);
    const guard = assistantScopeGuard(registry);
    for (const toolSet of [undefined, 'default', 'assistant'] as const) {
      const caller = { kind: 'mcp' as const, sessionId: 'other', folderId: folder.id, ...(toolSet === undefined ? {} : { toolSet }) };
      for (const id of [folder.id, child.id, leaf.id]) expect(guard.outOfScope(tree, caller, id), 'closed folder, descendant and historical leaf').toBe(toolSet !== 'assistant');
      expect(guard.outOfScope(tree, caller, outside.id), 'ordinary folder remains open').toBe(false);
    }
  } finally { db.close(); }
});
