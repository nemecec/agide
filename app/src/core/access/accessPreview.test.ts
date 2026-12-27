import { expect, it } from 'vitest';
import { accessDiffPreview } from './accessCard';

it.each([300, 20000])('shows a late edit in a long text of %s lines', (length) => {
  const before = Array.from({ length }, (_, i) => `line ${i}`);
  const after = [...before];
  after[length - 10] = 'changed';
  const preview = accessDiffPreview(before.join('\n'), after.join('\n'));
  expect(preview.lines.filter((line) => line.kind !== 'same')).toEqual([{ kind: 'removed', text: before[length - 10] }, { kind: 'added', text: 'changed' }]);
  expect(preview.omittedChanged).toBe(0);
  expect(preview.lines.length).toBeLessThanOrEqual(200);
});

it('shows changes at both ends with context', () => {
  const before = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  const after = [...before];
  after[0] = 'first'; after[299] = 'last';
  const preview = accessDiffPreview(before.join('\n'), after.join('\n'));
  expect(preview.lines.filter((line) => line.kind !== 'same').map((line) => line.text)).toEqual(['line 0', 'first', 'line 299', 'last']);
  expect(preview.lines).toContainEqual({ kind: 'same', text: 'line 1' });
  expect(preview.lines).toContainEqual({ kind: 'same', text: 'line 298' });
});

it('shows a marked excerpt of an oversized changed line', () => {
  const preview = accessDiffPreview('x'.repeat(100000), 'y'.repeat(100000));
  expect(preview.lines.map((line) => line.kind)).toEqual(['removed', 'added']);
  expect(preview.lines.every((line) => line.text.endsWith('…'))).toBe(true);
  expect(preview.lines.reduce((sum, line) => sum + line.text.length, 0)).toBeLessThanOrEqual(16000);
  expect(preview.omittedCharacters).toBeGreaterThan(0);
  expect(preview.omittedChanged).toBe(0);
});

it('counts changed omissions separately from equal omissions', () => {
  const preview = accessDiffPreview('old\n'.repeat(300), 'new\n'.repeat(300));
  expect(preview.lines).toHaveLength(200);
  expect(preview.omittedChanged).toBe(400);
  expect(preview.omittedEqual).toBe(1);
});

it('reports when the middle exceeds the comparison budget', () => {
  const preview = accessDiffPreview('old\n'.repeat(10000), 'new\n'.repeat(10000));
  expect(preview.compared).toBe(false);
  expect(preview.lines).toEqual([]);
});

it('identifies equal texts', () => {
  const text = 'same\n'.repeat(20000);
  const preview = accessDiffPreview(text, text);
  expect(preview.identical).toBe(true);
  expect(preview.lines.every((line) => line.kind === 'same')).toBe(true);
  expect(preview.omittedChanged).toBe(0);
});

it('keeps the complete diff of a small edit', () => {
  expect(accessDiffPreview('a\nb', 'a\nc').lines).toEqual([{ kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'added', text: 'c' }]);
});


it('matches a small middle after a long equal suffix', () => {
  const suffix = '\nsame'.repeat(20000);
  expect(accessDiffPreview('old' + suffix, 'new' + suffix).lines.filter((line) => line.kind !== 'same')).toEqual([{ kind: 'removed', text: 'old' }, { kind: 'added', text: 'new' }]);
});
