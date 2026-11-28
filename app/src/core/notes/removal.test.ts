import { describe, expect, it } from 'vitest';
import { removalDigest, removalItem } from './removal';

const note = (id: string, title = 'Plan', revision = 1) => ({ id, title, revision });

describe('removalDigest', () => {
  it('is the same for the same notes in any order', () => {
    expect(removalDigest([note('a'), note('b')]), 'the order of the list').toBe(removalDigest([note('b'), note('a')]));
    expect(removalDigest([note('a')]), 'a hex SHA-256').toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with a title, a revision, an id, a missing note or an added note', () => {
    const base = removalDigest([note('a'), note('b')]);
    expect(removalDigest([note('a', 'Renamed'), note('b')]), 'a rename between the card and the decision').not.toBe(base);
    expect(removalDigest([note('a', 'Plan', 2), note('b')]), 'a new revision').not.toBe(base);
    expect(removalDigest([note('a'), note('c')]), 'another note').not.toBe(base);
    expect(removalDigest([note('a')]), 'a note less').not.toBe(base);
    expect(removalDigest([note('a'), note('b'), note('c')]), 'a note added to the subtree').not.toBe(base);
  });

  it('does not run an id into a title', () => {
    expect(removalDigest([note('a', 'bc')]), 'the id and the title stay apart').not.toBe(removalDigest([note('ab', 'c')]));
  });
});

describe('removalItem', () => {
  it('lists the title, the size, who created the note and when it changed', () => {
    expect(removalItem({ title: 'Plan', chars: 42, createdBy: { kind: 'agent', sessionId: 's1' }, updatedAt: '2026-11-28T10:00:00.000Z' }), 'an agent note').toEqual({
      title: 'Plan',
      bytes: 42,
      createdBy: 'agent',
      changedAt: '2026-11-28T10:00:00.000Z',
    });
    expect(removalItem({ title: 'Mine', chars: 1, createdBy: { kind: 'user' }, updatedAt: 't' }).createdBy, 'a user note').toBe('user');
  });
});
