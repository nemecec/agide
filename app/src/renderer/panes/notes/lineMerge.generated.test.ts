import { expect, it } from 'vitest';
import { mergeRemote } from './lineMerge';

it('preserves independent generated edits in either writer order', () => {
  const edits = ['insert', 'replace', 'delete'] as const;
  for (const ending of ['\n', '\r\n']) {
    for (let size = 6; size <= 14; size += 2) {
      const base = Array.from({ length: size }, (_, i) => `base ${i}`);
      for (let left = 1; left < size - 3; left += 1) {
        const right = left + 2;
        for (const a of edits) for (const b of edits) {
          const apply = (rows: string[], at: number, kind: typeof edits[number], label: string): void => {
            rows.splice(at, kind === 'insert' ? 0 : 1, ...(kind === 'delete' ? [] : [label, `${label} continuation`]));
          };
          const mine = [...base]; apply(mine, left, a, 'mine');
          const theirs = [...base]; apply(theirs, right, b, 'theirs');
          const expected = [...base];
          apply(expected, right, b, 'theirs'); apply(expected, left, a, 'mine');
          const text = (rows: string[]): string => rows.join(ending);
          const label = `${size} lines: ${a} at ${left}, ${b} at ${right}, ${JSON.stringify(ending)}`;
          expect(mergeRemote(text(base), text(mine), text(theirs)), `both edits survive: ${label}`).toEqual({ ok: true, text: text(expected) });
          expect(mergeRemote(text(base), text(theirs), text(mine)), `writer order preserves the result: ${label}`).toEqual({ ok: true, text: text(expected) });
        }
      }
    }
  }
});
