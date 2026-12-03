import { useMemo } from 'react';
import { Hint } from '../../ui/Hint';
import { plainText } from '../review/plainText';
import { outlineOf } from './markdownTree';
import './notes.css';

/**
 * The headings of the note from its parsed text; a click moves the source and the preview to the heading. `current` is the line of
 * the source the user is at: the last heading at or before it is marked.
 */
export function Outline({ text, current, onSelect }: { readonly text: string; readonly current?: number; onSelect(line: number): void }) {
  const entries = useMemo(() => outlineOf(text), [text]);
  if (entries.length === 0) return <Hint data-testid="note-outline-empty">No headings yet.</Hint>;
  const here = current === undefined ? undefined : entries.findLast((entry) => entry.line <= current)?.line;
  return (
    <nav className="note-outline" aria-label="Outline" data-testid="note-outline">
      {entries.map((entry) => (
        <button
          key={`${String(entry.line)}:${entry.text}`}
          type="button"
          className="note-outline-entry"
          data-depth={entry.depth}
          data-current={entry.line === here || undefined}
          aria-current={entry.line === here ? 'location' : undefined}
          style={{ paddingLeft: `calc(var(--agide-space-2) * ${String(entry.depth)})` }}
          onClick={() => onSelect(entry.line)}
        >
          {plainText(entry.text) || '(empty heading)'}
        </button>
      ))}
    </nav>
  );
}
