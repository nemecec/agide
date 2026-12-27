import type { CSSProperties } from 'react';
import { diffLines } from '../../core/access/accessCard';
import { plainText } from '../panes/review/plainText';

const STYLE = {
  diff: {
    margin: 0,
    maxHeight: '24em',
    overflow: 'auto',
    padding: 'var(--agide-space-2)',
    borderRadius: 'var(--agide-radius-md)',
    background: 'var(--agide-surface-inset)',
    fontFamily: 'var(--agide-font-mono)',
    fontSize: 'var(--agide-type-mono-size)',
    lineHeight: 'var(--agide-type-mono-line)',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  added: { display: 'block', background: 'var(--agide-success-bg)' },
  removed: { display: 'block', background: 'var(--agide-danger-bg)' },
  same: { display: 'block' },
} satisfies Record<string, CSSProperties>;
const MARK = { same: ' ', added: '+', removed: '-' } as const;

export function LineDiff({ before, after, testId }: { readonly before: string; readonly after: string; readonly testId: string }) {
  const lines = diffLines(before, after);
  return (
    <pre style={STYLE.diff} data-testid={testId} aria-label="Changes">
      {lines.map((line, index) => (
        <span key={index} style={STYLE[line.kind]} data-line={line.kind}>
          {`${MARK[line.kind]} ${plainText(line.text, { multiline: true })}`}
        </span>
      ))}
    </pre>
  );
}
