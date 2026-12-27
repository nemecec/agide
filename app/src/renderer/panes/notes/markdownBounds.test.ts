import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('mdast-util-from-markdown', () => ({ fromMarkdown: vi.fn() }));
import { fromMarkdown } from 'mdast-util-from-markdown';
import { parseBounded } from './markdownTree';
beforeEach(() => { vi.mocked(fromMarkdown).mockReset(); });
it('rejects container nesting before calling the parser', () => {
  vi.mocked(fromMarkdown).mockReturnValue({ type: 'root', children: [] });
  expect(parseBounded('> '.repeat(2500) + 'text')).toBeUndefined();
  expect(fromMarkdown).not.toHaveBeenCalled();
});
it('returns plain text fallback when the parser fails', () => {
  vi.mocked(fromMarkdown).mockImplementation(() => { throw new Error('parse failure'); });
  expect(parseBounded('parser failure example')).toBeUndefined();
});
it('bounds the tree before recursive rendering', () => {
  let node: unknown = { type: 'text', value: 'text' };
  for (let depth = 0; depth < 100; depth++) node = { type: 'blockquote', children: [node] };
  vi.mocked(fromMarkdown).mockReturnValue(node as never);
  expect(parseBounded('deep returned tree')).toBeUndefined();
});

it('bounds the number of nodes before rendering', () => {
  vi.mocked(fromMarkdown).mockReturnValue({ type: 'root', children: Array.from({ length: 10_001 }, () => ({ type: 'text', value: 'word' })) } as never);
  expect(parseBounded('wide returned tree')).toBeUndefined();
});
