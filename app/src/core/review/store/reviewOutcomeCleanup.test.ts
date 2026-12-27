import { expect, it } from 'vitest';
import { migrate, openStore } from '../../store/Store';
import { REVIEW_MODULE, reviewMigrations } from './reviewMigrations';

it('removes pending outcomes only for the deleted swarm', () => {
  const db = openStore(':memory:');
  try {
    db.exec('CREATE TABLE swarms (id TEXT PRIMARY KEY)');
    migrate(db, REVIEW_MODULE, reviewMigrations);
    db.exec("INSERT INTO swarms VALUES ('sw_1'), ('sw_10'); INSERT INTO review_outcomes VALUES ('sw_1/worker', '{}'), ('sw_1/helper', '{}'), ('sw_10/worker', '{}'); DELETE FROM swarms WHERE id = 'sw_1'");
    expect(db.prepare('SELECT scope FROM review_outcomes').all(), 'deleting a swarm cleans its claims without matching another swarm prefix').toEqual([{ scope: 'sw_10/worker' }]);
  } finally { db.close(); }
});
