import { cutAtCharacter } from '../inbox/text';

/** Formats `Accessibility.getFullAXTree` nodes as the indented text `read_page` returns. */

export interface AxValue {
  readonly value?: unknown;
}

export interface AxNode {
  readonly nodeId: string;
  readonly parentId?: string;
  readonly childIds?: readonly string[];
  readonly ignored?: boolean;
  readonly role?: AxValue;
  readonly name?: AxValue;
  readonly value?: AxValue;
  readonly properties?: readonly { readonly name: string; readonly value: AxValue }[];
  readonly backendDOMNodeId?: number;
}

export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'treeitem',
]);

const SKIPPED_ROLES = new Set(['none', 'generic', 'InlineTextBox', 'LineBreak', 'presentation']);

export const text = (value: AxValue | undefined): string => (typeof value?.value === 'string' || typeof value?.value === 'number' ? String(value.value) : '');

/** The roles of fields that the user types into; `spinbutton` is a number field. */
export const TEXT_FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

const hasProperty = (node: AxNode, name: string): boolean => {
  const value = node.properties?.find((p) => p.name === name)?.value.value;
  return value !== undefined && value !== false && value !== '' && value !== 'false';
};

/**
 * Nodes that start an editable region without a text field role: Chromium gives a plain contenteditable
 * element the role `generic` and the property `editable`, and its text sits in child nodes. Text field roles
 * are excluded because the listing handles those lines itself.
 */
export function editableRoots(nodes: readonly AxNode[]): AxNode[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  return nodes.filter((node) => {
    if (node.backendDOMNodeId === undefined || !hasProperty(node, 'editable') || TEXT_FIELD_ROLES.has(text(node.role))) return false;
    const parent = node.parentId === undefined ? undefined : byId.get(node.parentId);
    return parent === undefined || !hasProperty(parent, 'editable');
  });
}

/** Nodes that give their value again in parts below them, as a date field does in its month and its year. The parts are fields of their own, and a listing can have them without the date. */
export function fieldsWithParts(nodes: readonly AxNode[]): AxNode[] {
  return nodes.filter((node) => node.backendDOMNodeId !== undefined && text(node.value) !== '' && (node.childIds?.length ?? 0) > 0 && !TEXT_FIELD_ROLES.has(text(node.role)));
}

/** The ids of all nodes below `roots`, not the roots themselves. */
export function descendantIds(nodes: readonly AxNode[], roots: readonly AxNode[]): Set<string> {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const out = new Set<string>();
  const stack = roots.flatMap((root) => [...(root.childIds ?? [])]);
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (out.has(id)) continue;
    out.add(id);
    stack.push(...(byId.get(id)?.childIds ?? []));
  }
  return out;
}

export interface AxLine {
  readonly depth: number;
  readonly role: string;
  readonly name: string;
  readonly value: string;
  readonly backendNodeId: number | undefined;
  readonly protected: boolean;
  readonly disabled: boolean;
  readonly checked: string | undefined;
}

/** Walks the tree from its roots (or from one backend node) and returns the lines to show, ignored nodes promoted away. Nodes in `hiddenNodeIds` are left out with what is below them. */
export function axLines(nodes: readonly AxNode[], options: { readonly filter: 'interactive' | 'all'; readonly depth: number; readonly fromBackendNodeId?: number; readonly hiddenNodeIds?: ReadonlySet<string> }): AxLine[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const roots = nodes.filter((node) => node.parentId === undefined || !byId.has(node.parentId));
  const start = options.fromBackendNodeId === undefined ? roots : nodes.filter((node) => node.backendDOMNodeId === options.fromBackendNodeId);
  const lines: AxLine[] = [];
  const visit = (node: AxNode, depth: number): void => {
    if (depth > options.depth || options.hiddenNodeIds?.has(node.nodeId) === true) return;
    const role = text(node.role);
    const shown = node.ignored !== true && !SKIPPED_ROLES.has(role) && role !== '' && (options.filter === 'all' || INTERACTIVE_ROLES.has(role));
    const named = text(node.name) !== '' || INTERACTIVE_ROLES.has(role) || role === 'heading' || role === 'image';
    const property = (name: string): unknown => node.properties?.find((p) => p.name === name)?.value.value;
    if (shown && (options.filter === 'interactive' || named || role === 'RootWebArea')) {
      lines.push({
        depth,
        role,
        name: text(node.name),
        value: text(node.value),
        backendNodeId: node.backendDOMNodeId,
        protected: property('protected') === true,
        disabled: property('disabled') === true,
        checked: property('checked') === undefined ? undefined : String(property('checked')),
      });
    }
    const next = shown && (options.filter === 'all' || named) ? depth + 1 : depth;
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) visit(child, next);
    }
  };
  for (const node of start) visit(node, 0);
  return lines;
}

/** One line of output: indentation, role, quoted name, value, state flags and the ref. */
export function formatAxLine(line: AxLine, ref: string | undefined, value: string): string {
  const parts = [`${'  '.repeat(line.depth)}${line.role}`];
  if (line.name !== '') parts.push(JSON.stringify(line.name.length > 200 ? `${cutAtCharacter(line.name, 199)}…` : line.name));
  if (value !== '') parts.push(`value=${JSON.stringify(value)}`);
  if (line.checked !== undefined) parts.push(`checked=${line.checked}`);
  if (line.disabled) parts.push('disabled');
  if (ref !== undefined) parts.push(`[${ref}]`);
  return parts.join(' ');
}

export interface FindMatch {
  readonly line: AxLine;
}

/** Literal, case-insensitive match on role, accessible name and value. At most `limit` matches and the total. */
export function findInLines(lines: readonly AxLine[], query: string, limit = 20): { readonly matches: AxLine[]; readonly total: number } {
  const needle = query.trim().toLowerCase();
  const hits = lines.filter((line) => line.backendNodeId !== undefined && `${line.role} ${line.name} ${line.value}`.toLowerCase().includes(needle));
  return { matches: hits.slice(0, limit), total: hits.length };
}
