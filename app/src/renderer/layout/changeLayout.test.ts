// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { changeLayout } from './changeLayout';

const NO_PLACE = 'No place for the pane.';
const replaceTitle = (view: { revision: number }) => [{ op: 'replace', path: '/title', value: `after ${view.revision}` }];

/** A layout store that refuses a change planned on an older revision, as the app does. `beforeApply` runs before each change. */
function installLayout(beforeApply: (save: () => void) => void) {
  let revision = 3;
  const applied: unknown[] = [];
  const fake = installFakeApi({
    layout_get: () => ({ layoutId: 'default', revision, layout: {} }),
    layout_apply: (input: unknown) => {
      beforeApply(() => (revision += 1));
      if ((input as { expectedRevision: number }).expectedRevision !== revision) {
        return { ok: false, error: { code: 'invalid_input', message: `layout default is at revision ${revision}`, details: { currentRevision: revision } } };
      }
      applied.push(input);
      revision += 1;
      return { changed: true, revision };
    },
  });
  return { fake, applied };
}

const callsOf = (fake: { invoke: { mock: { calls: unknown[][] } } }, command: string): number => fake.invoke.mock.calls.filter(([id]) => id === command).length;

afterEach(() => {
  Object.defineProperty(window, 'api', { value: undefined, configurable: true, writable: true });
});

describe('changeLayout', () => {
  it('reads the layout once when the first change is accepted', async () => {
    const { fake, applied } = installLayout(() => undefined);
    expect(await changeLayout(replaceTitle, NO_PLACE), 'no failure').toBeUndefined();
    expect(applied, 'one change, planned on the revision of the read').toEqual([{ layoutId: 'default', expectedRevision: 3, patch: [{ op: 'replace', path: '/title', value: 'after 3' }] }]);
    expect(callsOf(fake, 'layout_get'), 'the number of reads').toBe(1);
  });

  it('plans again from the current layout when a save of the dock comes between the read and the change', async () => {
    let saves = 1;
    const { applied } = installLayout((save) => {
      if (saves-- > 0) save();
    });
    expect(await changeLayout(replaceTitle, NO_PLACE), 'no failure').toBeUndefined();
    expect(applied, 'one change, planned on the revision of the save').toEqual([{ layoutId: 'default', expectedRevision: 4, patch: [{ op: 'replace', path: '/title', value: 'after 4' }] }]);
  });

  it('gives up with the message of the refusal when the layout changes every time', async () => {
    let changes = 0;
    const { fake, applied } = installLayout((save) => {
      changes += 1;
      if (changes > 10) throw new Error('the attempts have no limit');
      save();
    });
    expect(await changeLayout(replaceTitle, NO_PLACE), 'the refusal of the last attempt').toBe('layout default is at revision 6');
    expect(applied, 'nothing is applied').toEqual([]);
    expect(callsOf(fake, 'layout_apply'), 'the number of attempts').toBe(3);
  });

  it('does not repeat a change that is refused for another reason', async () => {
    const fake = installFakeApi({
      layout_get: { layoutId: 'default', revision: 3, layout: {} },
      layout_apply: { ok: false, error: { code: 'invalid_input', message: 'the layout is invalid', details: { issues: [] } } },
    });
    expect(await changeLayout(replaceTitle, NO_PLACE), 'the message of the refusal').toBe('the layout is invalid');
    expect(callsOf(fake, 'layout_apply'), 'one attempt').toBe(1);
  });

  it('applies nothing without a plan or a layout', async () => {
    const { fake } = installLayout(() => undefined);
    expect(await changeLayout(() => undefined, NO_PLACE), 'no plan').toBe(NO_PLACE);
    fake.respond('layout_get', { ok: false, error: { code: 'failed', message: 'no layout' } });
    expect(await changeLayout(replaceTitle, NO_PLACE), 'no layout').toBe('no layout');
    expect(callsOf(fake, 'layout_apply'), 'no change is sent').toBe(0);
  });
});
