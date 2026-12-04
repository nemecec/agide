import { describe, expect, it } from 'vitest';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from './SqliteInboxService';
import { SqliteTaskStore } from './SqliteTaskStore';
import { TaskError } from './taskService';

describe('task store methods of milestone 6', () => {
  it('no longer answer not_built: delete, move and reminder update run', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    new SqliteInboxService(db, tree);
    const tasks = new SqliteTaskStore(db, tree, { defaultZone: 'UTC' });
    const task = tasks.createTask({ folderId: null, title: 'Keep me' });
    const reminder = tasks.createReminder({ folderId: null, title: 'Soon', dtstart: '2999-01-01T09:00' });
    const refusals: string[] = [];
    for (const work of [() => tasks.moveTask(task.id, {}), () => tasks.updateReminder(reminder.id, { title: 'Later' }), () => tasks.deleteTask(task.id)]) {
      try {
        work();
      } catch (error) {
        refusals.push(error instanceof TaskError ? error.code : String(error));
      }
    }
    expect(refusals, 'none of the three refused').toEqual([]);
    expect(tasks.getTask(task.id), 'the delete removed the task').toBeUndefined();
  });
});
