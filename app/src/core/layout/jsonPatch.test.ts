import { expect, it } from 'vitest';
import { applyPatch } from './jsonPatch';
it('refuses repeated copies before the result grows beyond the size limit', () => {
  const document = { text: 'a'.repeat(1024) };
  const result = applyPatch(document, Array.from({ length: 14 }, (_, i) => ({ op: 'copy' as const, from: '', path: `/copy${i}` })));
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.issues[0]?.message).toContain('size limit');
  expect(document).toEqual({ text: 'a'.repeat(1024) });
  expect(applyPatch({ a: [1] }, [{ op: 'copy', from: '/a', path: '/b' }])).toEqual({ ok: true, value: { a: [1], b: [1] } });
});
