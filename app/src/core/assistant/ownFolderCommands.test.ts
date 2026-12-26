import { expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import { toolsFrom } from '../mcp/tools';
import { openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { SqliteTaskStore } from '../inbox/SqliteTaskStore';
import { ItemContext } from '../inbox/ItemContext';
import { ViewTracker } from '../inbox/ViewTracker';
import { registerTaskCommands } from '../inbox/taskCommands';
import { registerInboxCommands } from '../inbox/inboxCommands';
import { OWN_FOLDER_COMMANDS } from './commands';
it('adds the own-folder tools to assistant and retains the other tool sets', () => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db); const inbox = new SqliteInboxService(db, tree); const views = new ViewTracker(inbox);
  try {
    const registry = new CommandRegistry();
    registerTaskCommands(registry, { tasks: new SqliteTaskStore(db, tree), tree });
    registerInboxCommands(registry, { inbox, tree, views, context: new ItemContext(db, tree, { get: () => undefined }) });
    const names = (set: 'assistant' | 'default' | 'worker' | 'reviewer') => toolsFrom(registry, 'app', set).map(t => t.name).sort();
    expect(names('assistant'), 'exact own-folder set').toEqual([...OWN_FOLDER_COMMANDS].sort());
    for (const set of ['default', 'worker'] as const) expect(names(set), `${set} retains all own-folder tools`).toEqual(expect.arrayContaining([...OWN_FOLDER_COMMANDS]));
    expect(names('reviewer'), 'reviewer has none').toEqual([]);
    for (const name of ['task_delete', 'task_move', 'reminder_delete']) expect(names('assistant'), 'destructive tools excluded').not.toContain(name);
  } finally { views.dispose(); inbox.dispose(); db.close(); }
});
