import { expect, it } from 'vitest';
import { MemorySessionRefsStore, SqliteSessionRefsStore } from '../../../core/sessionrefs';
import { openStore } from '../../../core/store';
import { label, propertyCase } from './support';

function checkDisplacedRemoval(kind: 'memory' | 'sqlite', count: number) {
  const db = openStore(':memory:');
  const store = kind === 'memory' ? new MemorySessionRefsStore() : new SqliteSessionRefsStore(db);
  const target = label(300);
  try {
    store.upsert('s', Array.from({ length: count }, (_, i) => label(i + 1)));
    store.upsert('s', [target], 'task-start');
    store.set('s', label(400));
    const visible = () => store.labelsOf('s').filter(r => !r.suppressed && r.refKey !== target.refKey).map(r => r.refKey);
    const before = visible();
    store.remove('s', target.refKey, target.relation);
    expect(visible()).toEqual(before);
    expect(store.labelsOf('s').find(r => r.refKey === target.refKey)?.suppressed).toBe(true);
  } finally {
    db.close();
  }
}

it.each(['memory', 'sqlite'] as const)('removing a displaced task label preserves other active labels in %s', kind => {
  checkDisplacedRemoval(kind, 199);
});

propertyCase('suppress displaced task', async (_seed, rand) => {
  checkDisplacedRemoval(rand(2) ? 'sqlite' : 'memory', 198 + rand(2));
});

it.each(['memory', 'sqlite'] as const)('removing a waiting task at the total ceiling preserves every active row in %s', kind => {
  const db = openStore(':memory:');
  const store = kind === 'memory' ? new MemorySessionRefsStore() : new SqliteSessionRefsStore(db);
  try {
    const rows = Array.from({ length: 200 }, (_, i) => label(i + 1));
    store.upsert('s', rows.map(row => ({
      ...row,
      suppressed: true
    })));
    store.upsert('s', rows.map((_, i) => label(201 + i)));
    const task = label(500);
    store.upsert('s', [task], 'task-start');
    const before = store.labelsOf('s');
    expect(store.remove('s', task.refKey, task.relation)).toEqual({ status: 'capacity' });
    expect(store.labelsOf('s')).toEqual(before);
  } finally {
    db.close();
  }
});
