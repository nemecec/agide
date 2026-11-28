/**
 * The full-text query of notes (0044 section 4.10). The text of a user or an agent is split on white space and each word
 * is quoted, since an unbalanced quote or an operator in the text is a syntax error in FTS5 (P53). A trailing `*` on a
 * word of at least two letters stays a prefix query. The words are joined with `AND`; no other syntax is offered.
 */
export function ftsQuery(text: string): string {
  return text
    .split(/\s+/u)
    .filter((word) => word !== '')
    .map(quoteWord)
    .join(' AND ');
}

const letters = (word: string): number => [...word].filter((char) => /\p{L}/u.test(char)).length;

function quoteWord(word: string): string {
  const prefix = word.endsWith('*') && letters(word.slice(0, -1)) >= 2;
  const bare = prefix ? word.slice(0, -1) : word;
  return `"${bare.replaceAll('"', '""')}"${prefix ? '*' : ''}`;
}
