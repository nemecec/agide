import { expect, it, vi } from 'vitest';
import { addOpenComposer, storeOpenComposers } from './openComposers';

it('stores the composers of one changeset that are on the page, and answers with the first refusal', async () => {
  const stored = vi.fn(async () => undefined);
  const refused = vi.fn(async () => 'the database is busy');
  const other = vi.fn(async () => 'another changeset');
  const gone = vi.fn(async () => 'a composer that is gone');
  addOpenComposer('cs_1', gone)();
  const remove = [addOpenComposer('cs_1', stored), addOpenComposer('cs_1', refused), addOpenComposer('cs_2', other)];
  try {
    expect(await storeOpenComposers('cs_1'), 'the refusal').toBe('the database is busy');
    expect([stored, refused, other, gone].map((store) => store.mock.calls.length), 'one store each, none for another changeset or a composer that is gone').toEqual([1, 1, 0, 0]);
    remove[1]!();
    expect(await storeOpenComposers('cs_1'), 'everything is stored').toBeUndefined();
  } finally {
    for (const off of remove) off();
  }
});
