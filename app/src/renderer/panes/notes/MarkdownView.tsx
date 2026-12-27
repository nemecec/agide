import { createElement, useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { noteLinkTarget } from '../../../core/notes/markdown';
import type { NoteLinkKind } from '../../../core/notes/types';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { plainText } from '../review/plainText';
import { parseBounded, textOf, type MdNode } from './markdownTree';
import { openNoteLink } from './noteLinks';
import './notes.css';

type Open = (link: { readonly targetKind: NoteLinkKind; readonly target: string }) => void;

/** A line of text of a note: control and bidirectional characters show as escapes, line breaks stay. */
const safe = (text: string): string => plainText(text, { multiline: true });

function Link({ node, open }: { readonly node: MdNode; readonly open: Open }): ReactNode {
  const destination = node.url ?? '';
  const target = noteLinkTarget(destination);
  const label = (node.children ?? []).map((child, index) => <Inline key={index} node={child} open={open} />);
  if (target === undefined) {
    // A scheme that does not act is shown as text with its destination, so the reader sees where it pointed.
    return (
      <span className="md-dead-link" data-testid="note-dead-link">
        {label} ({safe(destination)})
      </span>
    );
  }
  const run = (): void => open(target);
  return (
    <a
      role="link"
      tabIndex={0}
      className="md-link"
      data-kind={target.targetKind}
      data-testid="note-link"
      title={safe(destination)}
      onClick={run}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === 'Enter') run();
      }}
    >
      {label}
    </a>
  );
}

function Inline({ node, open }: { readonly node: MdNode; readonly open: Open }): ReactNode {
  const children = (): ReactNode => (node.children ?? []).map((child, index) => <Inline key={index} node={child} open={open} />);
  switch (node.type) {
    case 'text':
      return safe(node.value ?? '');
    case 'emphasis':
      return <em>{children()}</em>;
    case 'strong':
      return <strong>{children()}</strong>;
    case 'delete':
      return <del>{children()}</del>;
    case 'inlineCode':
      return <code className="md-code">{safe(node.value ?? '')}</code>;
    case 'break':
      return <br />;
    case 'link':
      return <Link node={node} open={open} />;
    case 'image':
    case 'imageReference':
      // Never fetched: the reader gets the alt text and the address as text.
      return (
        <span className="md-image" data-testid="note-image">
          [image: {safe(node.alt ?? '')}]{node.url === undefined ? '' : ` ${safe(node.url)}`}
        </span>
      );
    case 'html':
      return <code className="md-html">{safe(node.value ?? '')}</code>;
    case 'footnoteReference':
      return <sup>[{safe(node.identifier ?? '')}]</sup>;
    case 'linkReference':
      return <>{children()}</>;
    default:
      return safe(textOf(node));
  }
}

const inline = (nodes: readonly MdNode[] | undefined, open: Open): ReactNode => (nodes ?? []).map((child, index) => <Inline key={index} node={child} open={open} />);

function Block({ node, open }: { readonly node: MdNode; readonly open: Open }): ReactNode {
  const blocks = (): ReactNode => (node.children ?? []).map((child, index) => <Block key={index} node={child} open={open} />);
  switch (node.type) {
    case 'paragraph':
      return <p>{inline(node.children, open)}</p>;
    case 'heading':
      return createElement(`h${String(Math.min(6, Math.max(1, node.depth ?? 1)))}`, { 'data-line': node.position?.start.line }, inline(node.children, open));
    case 'blockquote':
      return <blockquote>{blocks()}</blockquote>;
    case 'code':
      return (
        <pre className="md-pre">
          <code>{safe(node.value ?? '')}</code>
        </pre>
      );
    case 'html':
      return <pre className="md-pre md-html">{safe(node.value ?? '')}</pre>;
    case 'thematicBreak':
      return <hr />;
    case 'list': {
      const Tag = node.ordered === true ? 'ol' : 'ul';
      return <Tag {...(node.ordered === true && node.start != null ? { start: node.start } : {})}>{blocks()}</Tag>;
    }
    case 'listItem':
      return (
        <li>
          {node.checked === true || node.checked === false ? <input type="checkbox" className="md-task" checked={node.checked} disabled readOnly aria-label={node.checked ? 'Done' : 'Open'} /> : null}
          {(node.children ?? []).map((child, index) => (child.type === 'paragraph' ? <span key={index}>{inline(child.children, open)}</span> : <Block key={index} node={child} open={open} />))}
        </li>
      );
    case 'table':
      return (
        <table className="md-table">
          <tbody>
            {(node.children ?? []).map((row, rowIndex) => (
              <tr key={rowIndex}>
                {(row.children ?? []).map((cell, cellIndex) => {
                  const align = node.align?.[cellIndex] ?? undefined;
                  const Cell = rowIndex === 0 ? 'th' : 'td';
                  return (
                    <Cell key={cellIndex} {...(align === undefined ? {} : { style: { textAlign: align as 'left' | 'right' | 'center' } })}>
                      {inline(cell.children, open)}
                    </Cell>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case 'footnoteDefinition':
      return (
        <div className="md-footnote">
          <sup>[{safe(node.identifier ?? '')}]</sup> {blocks()}
        </div>
      );
    case 'definition':
      return null;
    default:
      return <p>{safe(textOf(node))}</p>;
  }
}

/**
 * The rendered view (0044 sections 4.10 and 4.11): the mdast of the text as React elements, never as markup. Raw HTML shows as text, an
 * image as its alt text and address, and a link acts only when the user clicks it and only for the schemes of the record; any other
 * scheme shows as text with its destination. A text above the bound of `markdownTree` is shown as plain text and never parsed.
 */
export function MarkdownView({ text, folderId }: { readonly text: string; readonly folderId: string }) {
  const [failure, setFailure] = useState<string>();
  const tree = useMemo(() => parseBounded(text), [text]);
  const open = useCallback<Open>((link) => void openNoteLink(link, folderId).then(setFailure), [folderId]);
  if (tree === undefined)
    return (
      <div className="md-view" data-testid="note-preview-plain">
        <Hint data-testid="note-preview-large">This document could not be rendered within the preview limits. It shows as plain text; the source view edits it.</Hint>
        <pre className="md-pre">{safe(text)}</pre>
      </div>
    );
  return (
    <div className="md-view" data-testid="note-preview">
      {(tree.children ?? []).map((node, index) => (
        <Block key={index} node={node} open={open} />
      ))}
      {failure === undefined ? null : (
        <Notice tone="danger" data-testid="note-link-failure">
          {failure}
        </Notice>
      )}
    </div>
  );
}
