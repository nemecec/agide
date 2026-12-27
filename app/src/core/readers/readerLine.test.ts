import { expect, it } from 'vitest';
import { readerLine } from './readerLine';
it('renders hidden characters and empty titles safely', () => {
  expect(readerLine(null), 'null retained').toBeNull();
  expect(readerLine(' \n\t '), 'empty title removed').toBeNull();
  expect(readerLine('a\nb'), 'title fits one line').toBe('a b');
  expect(readerLine('a\u202eb'), 'directional character visible').toBe('a\\u{202E}b');
  expect([...readerLine('😀'.repeat(61))!], 'cap counts code points').toHaveLength(60);
});
