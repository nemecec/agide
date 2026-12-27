import type { CopyApplyInput, CopyItemId, CopyItemPreview, CopyPreview, CopyResult, McpMark, McpServerPreview, OutsideLink, SkipReason } from '../../../core/setup/copy/types';

/** What the user ticked in the preview. */
export interface CopyChoice {
  readonly items: readonly CopyItemId[];
  readonly servers: readonly string[];
  readonly outsideLinks: readonly string[];
  readonly replace: boolean;
}

/** The ids of the links that can be ticked: the ones the main process does not refuse. */
export const tickableLinkIds = (preview: CopyPreview): string[] => preview.outsideLinks.filter((link) => link.refused === undefined).map((link) => link.id);

export const REFUSED_WORDS = 'not copied: points to a folder with credentials';

/** One line under a link: where it lies and where it points, or why it is not copied. */
export function linkNote(link: OutsideLink): string {
  const parts = [`in ${link.item}`, `points to ${link.targetDir}`];
  if (link.refused !== undefined) parts.push(REFUSED_WORDS);
  return parts.join(', ');
}

/**
 * The first choice for a preview: every item the source has and the profile has not, unless it is over the limits of the copy.
 * No server and no outside link is ticked: an entry may hold a secret, and a link copies the files it points to.
 */
export function defaultChoice(preview: CopyPreview): CopyChoice {
  return { items: preview.items.filter((item) => !item.existsInTarget && !item.overLimit).map((item) => item.id), servers: [], outsideLinks: [], replace: false };
}

export function refreshedChoice(preview: CopyPreview, choice: CopyChoice): CopyChoice {
  return {
    ...choice,
    items: choice.items.filter((id) => preview.items.some((item) => item.id === id && !item.overLimit)),
    servers: choice.servers.filter((name) => preview.mcpServers.some((server) => server.name === name)),
    outsideLinks: choice.outsideLinks.filter((id) => tickableLinkIds(preview).includes(id)),
  };
}

export const toggle = <T,>(list: readonly T[], value: T, on: boolean): T[] => (on ? (list.includes(value) ? [...list] : [...list, value]) : list.filter((candidate) => candidate !== value));

export function applyInput(source: string | CopyPreview, choice: CopyChoice): CopyApplyInput {
  return { ...(typeof source === 'string' ? { source } : { source: source.typedSource ?? source.source }), items: [...choice.items], mcpServers: [...choice.servers], outsideLinks: [...choice.outsideLinks], replace: choice.replace };
}

const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

/** One line under an item: its size, whether the profile has it, and whether it is over the limits. */
export function itemNote(item: CopyItemPreview): string {
  const parts = [item.kind === 'directory' ? `${item.files} ${item.files === 1 ? 'file' : 'files'}, ${kb(item.bytes)}` : kb(item.bytes)];
  if (item.existsInTarget) parts.push('already in this profile');
  if (item.overLimit) parts.push('too large to copy');
  if (item.skipped.length > 0) parts.push('some links are skipped');
  return parts.join(', ');
}

const MARK_WORDS: Readonly<Record<McpMark, string>> = { env: 'environment variables', headers: 'headers', 'url-credentials': 'credentials in an address', arguments: 'arguments, not inspected', 'source-path': 'paths into the source folder' };

/** The plain words of a server's marks. A server without marks has none. */
export function serverMarks(server: McpServerPreview): string | undefined {
  return server.marks.length === 0 ? undefined : `may hold secrets (${server.marks.map((mark) => MARK_WORDS[mark]).join(', ')})`;
}

export function serverNote(server: McpServerPreview): string {
  const parts: string[] = [server.transport === 'unknown' ? 'unknown transport' : server.transport];
  const marks = serverMarks(server);
  if (marks !== undefined) parts.push(marks);
  if (server.existsInTarget) parts.push('already in this profile');
  return parts.join(', ');
}

export function referencesSentence(count: number): string | undefined {
  if (count <= 0) return undefined;
  return `${count} ${count === 1 ? 'place in settings.json names' : 'places in settings.json name'} the source folder. Available hook files copied with settings.json can be updated; review the other references by hand.`;
}

const SKIP_WORDS: Readonly<Record<SkipReason, string>> = {
  'missing-source': 'the source file is missing',
  exists: 'already in this profile',
  'not-a-regular-file': 'not a regular file',
  'missing-target': 'the link leads nowhere',
  'link-loop': 'a link that loops',
  'target-is-a-link': 'the profile holds a link there',
  unreadable: 'could not be read',
  'outside-link': 'a link out of its folder that was not copied',
  sensitive: 'inside a folder that holds secrets or the data of this app',
};

export const skipWords = (reason: SkipReason): string => SKIP_WORDS[reason];

/** What the result of an apply says in one sentence. */
export function resultSentence(result: CopyResult): string {
  const copied = result.copied.length;
  return `${copied} ${copied === 1 ? 'entry was' : 'entries were'} copied, ${result.skipped.length} skipped, ${result.replaced.length} replaced.`;
}
