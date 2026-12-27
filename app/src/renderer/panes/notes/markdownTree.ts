import { withinMdastBounds } from '../../../core/notes/mdastFacts';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

/**
 * The mdast of a note for the rendered view and the outline (0044 section 4.11). Only the fields the views read are typed, so the
 * panes depend on this shape and not on the types of the parser packages.
 */
export interface MdNode {
  readonly type: string;
  readonly value?: string;
  readonly children?: readonly MdNode[];
  readonly depth?: number;
  readonly ordered?: boolean | null;
  readonly start?: number | null;
  readonly checked?: boolean | null;
  readonly url?: string;
  readonly alt?: string | null;
  readonly lang?: string | null;
  readonly align?: readonly (string | null)[] | null;
  readonly identifier?: string;
  readonly position?: { readonly start: { readonly line: number } };
}

/**
 * A text longer than this is not parsed: the parse runs synchronously on the renderer thread and its cost grows with the text
 * faster than linearly (measured in `docs/measurements/w-editor.md`), so the rendered view shows a longer text as plain text and the
 * outline stays empty.
 */
export const PREVIEW_MAX_CHARS = 50_000;

let lastParse: { readonly text: string; readonly tree: MdNode } | undefined;

/** The mdast of a text. The rendered view and the outline ask for the same text one after the other, so the last parse is kept. */
export function parseMarkdown(text: string): MdNode {
  if (lastParse?.text === text) return lastParse.tree;
  const tree = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as unknown as MdNode;
  lastParse = { text, tree };
  return tree;
}

/** Bounded parsing and tree traversal; a rejected text or parser failure gives the plain text fallback. */
export function parseBounded(text: string): MdNode | undefined {
  if (text.length > PREVIEW_MAX_CHARS || !withinMdastBounds(text, PREVIEW_MAX_CHARS)) return undefined;
  try {
    const tree = parseMarkdown(text);
    const pending = [{ node: tree, depth: 0 }];
    let count = 0;
    while (pending.length > 0) {
      const { node, depth } = pending.pop()!;
      if (depth > 32 || ++count > 10_000) return undefined;
      for (const child of node.children ?? []) pending.push({ node: child, depth: depth + 1 });
    }
    return tree;
  } catch {
    return undefined;
  }
}

/** The text of a node and everything inside it, without any formatting. */
export function textOf(node: MdNode): string {
  if (node.value !== undefined) return node.value;
  if (node.type === 'image') return node.alt ?? '';
  return (node.children ?? []).map(textOf).join('');
}

export interface OutlineEntry {
  readonly depth: number;
  readonly text: string;
  readonly line: number;
}

/** The headings of a text in document order, from the parsed tree (a `#` inside a code block is no heading). */
export function outlineOf(text: string): OutlineEntry[] {
  const tree = parseBounded(text);
  if (tree === undefined) return [];
  const entries: OutlineEntry[] = [];
  const walk = (node: MdNode): void => {
    if (node.type === 'heading') entries.push({ depth: node.depth ?? 1, text: textOf(node).trim(), line: node.position?.start.line ?? 1 });
    else for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return entries;
}
