import { expect, it } from 'vitest';
import { cardRevisionOf, waitLeftText, LAUNCH_CLASS } from './heldItem';
it('describes each remaining span and the way a launch ends', () => {
  for (const [ms, span] of [[30000, 'less than a minute more'], [60000, '1 more minute'], [840000, '14 more minutes']] as const) {
    const at = new Date(ms).toISOString();
    expect(waitLeftText(at, 0, LAUNCH_CLASS), 'launch asks again').toBe(`Waits ${span}; then ask the assistant again.`);
    for (const kind of [undefined, 'build.run']) expect(waitLeftText(at, 0, kind), 'ordinary request uses terminal').toBe(`Waits ${span}; then the dialog in the session's terminal decides.`);
  }
  for (const at of ['invalid', new Date(0).toISOString(), new Date(-1).toISOString()]) expect(waitLeftText(at, 0), 'expired or invalid').toBeUndefined();
});
it('accepts only a lower-case full revision in an app line', () => {
  const revision = 'a'.repeat(64);
  expect(cardRevisionOf({ appLine: { revision } }), 'valid revision').toBe(revision);
  for (const payload of [null, 'text', {}, { appLine: null }, ...[1, 'a', revision.toUpperCase()].map(revision => ({ appLine: { revision } }))]) expect(cardRevisionOf(payload), 'invalid revision').toBeUndefined();
});
