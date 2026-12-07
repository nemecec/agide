import { describe, expect, it } from 'vitest';
import type { CopyItemPreview, CopyPreview, CopyResult, McpServerPreview } from '../../../core/setup/copy/types';
import { applyInput, defaultChoice, itemNote, linkNote, referencesSentence, resultSentence, serverMarks, serverNote, skipWords, tickableLinkIds, toggle } from './copyModel';

const item = (id: CopyItemPreview['id'], over: Partial<CopyItemPreview> = {}): CopyItemPreview => ({ id, kind: 'directory', files: 3, bytes: 2048, existsInTarget: false, skipped: [], overLimit: false, ...over });
const server = (name: string, over: Partial<McpServerPreview> = {}): McpServerPreview => ({ name, transport: 'stdio', marks: [], existsInTarget: false, ...over });
const preview = (over: Partial<CopyPreview> = {}): CopyPreview => ({
  source: '/src',
  target: '/dst',
  items: [],
  mcpServers: [],
  outsideLinks: [],
  mcpUnreadable: false,
  marketplaces: [],
  plugins: [],
  limits: { maxBytes: 50 * 1024 * 1024, maxFiles: 5000 },
  ...over,
});

describe('the first choice for a preview', () => {
  it('ticks the items the profile does not have and leaves the others unticked', () => {
    const choice = defaultChoice(preview({ items: [item('skills'), item('commands', { existsInTarget: true }), item('CLAUDE.md', { kind: 'file', files: 1 })] }));
    expect(choice.items, 'skills and CLAUDE.md are new to the profile, commands exists there').toEqual(['skills', 'CLAUDE.md']);
  });

  it('leaves an item unticked that is over the limits of the copy', () => {
    expect(defaultChoice(preview({ items: [item('skills', { overLimit: true })] })).items, 'a copy of it would stop with an error').toEqual([]);
  });

  it('ticks no MCP server, because an entry may hold a secret', () => {
    const choice = defaultChoice(preview({ mcpServers: [server('plain'), server('keyed', { marks: ['env'] })] }));
    expect(choice.servers, 'no server ticked').toEqual([]);
    expect(choice.replace, 'replace is off').toBe(false);
  });
});

describe('the input of the apply', () => {
  it('carries the source and the ticks', () => {
    expect(applyInput('/src', { items: ['skills'], servers: ['a'], outsideLinks: ['skills/x'], replace: true }), 'the command input').toEqual({ source: '/src', items: ['skills'], mcpServers: ['a'], outsideLinks: ['skills/x'], replace: true });
  });

  it('carries an empty list of links when none is ticked', () => {
    expect(applyInput('/src', defaultChoice(preview())).outsideLinks, 'no link').toEqual([]);
  });

  it('toggles a value in a list without a duplicate', () => {
    expect(toggle(['a'], 'b', true), 'added').toEqual(['a', 'b']);
    expect(toggle(['a', 'b'], 'b', true), 'added twice').toEqual(['a', 'b']);
    expect(toggle(['a', 'b'], 'a', false), 'removed').toEqual(['b']);
  });
});

describe('the links that leave the source', () => {
  it('ticks no link by default, even when the preview has links', () => {
    const links = [{ id: 'skills/a', item: 'skills' as const, name: 'a', targetDir: '~/x' }];
    expect(defaultChoice(preview({ outsideLinks: links })).outsideLinks, 'none ticked').toEqual([]);
  });

  it('lists the ids that can be ticked and leaves out a refused link', () => {
    const links = [
      { id: 'skills/a', item: 'skills' as const, name: 'a', targetDir: '~/x' },
      { id: 'skills/b', item: 'skills' as const, name: 'b', targetDir: '~/.aws', refused: 'sensitive' as const },
    ];
    expect(tickableLinkIds(preview({ outsideLinks: links })), 'only the first').toEqual(['skills/a']);
  });

  it('names the item and the folder of a link, and the reason for a refused one', () => {
    expect(linkNote({ id: 'a/b', item: 'agents', name: 'b', targetDir: '~/team' }), 'plain').toBe('in agents, points to ~/team');
    expect(linkNote({ id: 'a/b', item: 'agents', name: 'b', targetDir: '~/.ssh', refused: 'sensitive' }), 'refused').toBe('in agents, points to ~/.ssh, not copied: points to a folder with credentials');
  });
});

describe('the words of the preview', () => {
  it('notes the size of an item, that the profile has it, and what blocks it', () => {
    expect(itemNote(item('skills')), 'a directory').toBe('3 files, 2 KB');
    expect(itemNote(item('hooks', { files: 1, bytes: 10 })), 'one file, bytes').toBe('1 file, 10 bytes');
    expect(itemNote(item('settings.json', { kind: 'file', bytes: 5 * 1024 * 1024 })), 'a file in megabytes').toBe('5.0 MB');
    expect(itemNote(item('commands', { existsInTarget: true })), 'present in the profile').toContain('already in this profile');
    expect(itemNote(item('agents', { overLimit: true })), 'over the limit').toContain('too large to copy');
    expect(itemNote(item('agents', { skipped: [{ path: 'agents/x', reason: 'link-loop' }] })), 'skipped links').toContain('some links are skipped');
  });

  it('says that a server with environment variables, headers or credentials in its address may hold secrets', () => {
    expect(serverMarks(server('a')), 'no marks').toBeUndefined();
    expect(serverMarks(server('a', { marks: ['env'] })), 'environment').toBe('may hold secrets (environment variables)');
    expect(serverMarks(server('a', { marks: ['headers', 'url-credentials'] })), 'headers and address').toBe('may hold secrets (headers, credentials in the address)');
    expect(serverNote(server('a', { transport: 'http', marks: ['headers'], existsInTarget: true })), 'transport, marks and presence').toBe('http, may hold secrets (headers), already in this profile');
    expect(serverNote(server('a', { transport: 'unknown' })), 'unknown transport').toBe('unknown transport');
  });

  it('writes the references into the source folder as a sentence only when there are some', () => {
    expect(referencesSentence(0), 'none').toBeUndefined();
    expect(referencesSentence(1), 'one').toContain('1 place in settings.json names the source folder');
    expect(referencesSentence(4), 'several').toContain('4 places in settings.json name the source folder');
  });

  it('words a skip reason and sums a result', () => {
    expect(skipWords('exists'), 'exists').toBe('already in this profile');
    const result: CopyResult = { copied: ['a', 'b'], skipped: [{ path: 'c', reason: 'exists' }], replaced: ['b'], sourcePathReferencesLeft: 0, hookPathsRewritten: 0, truncated: false };
    expect(resultSentence(result), 'counts').toBe('2 entries were copied, 1 skipped, 1 replaced.');
    expect(resultSentence({ ...result, copied: ['a'] }), 'one entry').toBe('1 entry was copied, 1 skipped, 1 replaced.');
  });
});
