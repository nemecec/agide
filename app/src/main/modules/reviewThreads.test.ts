import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../core/commands/types';
import { EDITOR_LIMITS } from '../../core/editor/limits';
import { startAppModules, type AppModules } from '../appForTests';
import { codeOf, ui } from './notesTestKit';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The thread commands of the review module in the real module graph: the handler of `review_file_text` over the guarded Git
 * of the capture, and the blob reader and the symbol rule behind the threads of the manager. The cases that no builder
 * changes are in `editorModuleGraph.test.ts`.
 */

const saved = { ...process.env };
let dir: string;
let taskBase: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-threads-'));
  taskBase = mkdtempSync(join(tmpdir(), 'review-threads-base-'));
  process.env['AGIDE_SWARM_RUNTIME'] = 'fake';
  process.env['AGIDE_TASK_BASE'] = taskBase;
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
    process.env = { ...saved };
  } finally {
    removeTrees(dir, taskBase);
  }
});

/** How long a wait may take: it ends at once when its condition holds, so a loaded machine gets the time it needs. */
const WAIT_MS = 30_000;
vi.setConfig({ testTimeout: 4 * WAIT_MS, hookTimeout: 2 * WAIT_MS });

async function until<T>(read: () => T | false | undefined, what: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const found = read();
    if (found !== false && found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const BASE_CART = ['export class Cart {', '  total = 0;', '', '  add(price: number): void {', '    this.total += price;', '  }', '', '  clear(): void {', '    this.total = 0;', '  }', '}', ''].join('\n');
const CHECKED_CART = BASE_CART.replace('    this.total += price;', "    if (price < 0) throw new Error('negative');\n    this.total += price;");

describe('review_file_text and the thread seams in the real module graph', () => {
  const invoke = (id: string, input: unknown, caller: Caller = ui) => app!.commands.invoke(id, input, caller) as Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string; details?: unknown } }>;

  it('answers an unknown changeset as not found and a bad side as invalid input: the command has a handler', async () => {
    app = await startAppModules({ dataDir: dir });
    const input = { changesetId: 'cs_0123456789abcdef', file: 0, side: 'new' };
    expect(await codeOf(app, 'review_file_text', input, ui), 'the user asks for a changeset that is not there').toBe('not_found');
    expect(await codeOf(app, 'review_file_text', { ...input, side: 'sideways' }, ui), 'the input schema applies').toBe('invalid_input');
  });

  it('reads both sides of the files of a captured changeset from git, refuses what is not text or too large, and places a thread outside the diff with the enclosing symbol', async () => {
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, 'src'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'src', 'cart.ts'), BASE_CART);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    const agentEnds = join(taskBase, 'agent-ends');
    const started = await invoke('swarm_start', { definition: { version: 1, goal: 'file text', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: `/until ${agentEnds}\n/text done` }] } });
    expect(started.ok, 'the swarm started').toBe(true);
    const swarmId = (started.value as { swarmId: string }).swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, ui).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'src', 'cart.ts'), CHECKED_CART);
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'docs', 'notes.md'), '# Notes\n');
    writeFileSync(join(cwd, 'blob.bin'), Buffer.from([0x50, 0x4b, 0x00, 0x03]));
    writeFileSync(join(cwd, 'big.txt'), `${'a'.repeat(EDITOR_LIMITS.reviewMaxBytes)}\n`);
    writeFileSync(agentEnds, '');
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture at the end of the agent');
    await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? true : undefined), 'the pipeline');
    const fileOf = (path: string) => store.files(unit.id).find((file) => file.newPath === path)!.idx;
    const text = (path: string, side: 'old' | 'new') => invoke('review_file_text', { changesetId: unit.id, file: fileOf(path), side });

    expect(await text('src/cart.ts', 'new'), 'the new side is the text of the checkpoint').toMatchObject({ ok: true, value: { text: CHECKED_CART, bytes: Buffer.byteLength(CHECKED_CART) } });
    expect(await text('src/cart.ts', 'old'), 'the old side is the text of the base commit').toMatchObject({ ok: true, value: { text: BASE_CART, bytes: Buffer.byteLength(BASE_CART) } });
    expect(await text('docs/notes.md', 'old'), 'an added file has no old side').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'missing' } } });
    expect(await text('blob.bin', 'new'), 'a file with a zero byte is not text').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'binary' } } });
    expect(await text('big.txt', 'new'), 'a blob over five megabytes is not sent').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'too_large' } } });
    expect(await invoke('review_file_text', { changesetId: unit.id, file: 99, side: 'new' }), 'a file the changeset lacks').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await invoke('review_file_text', { changesetId: unit.id, file: 0, side: 'new' }, { kind: 'mcp', sessionId: 'someone', folderId: 'folder' }), 'the command is no tool: a session does not find it').toMatchObject({ ok: false, error: { code: 'not_found' } });

    const made = await invoke('review_thread', { action: 'create', changesetId: unit.id, anchor: { level: 'line', file: fileOf('src/cart.ts'), side: 'new', startLine: 10, endLine: 10 }, body: 'Why reset to zero?' });
    expect(made, 'a line that no hunk holds is placed by the text of the file').toMatchObject({
      ok: true,
      value: { anchor: { level: 'line', side: 'new', startLine: 10, endLine: 10, hunkHash: null }, snapshot: { wholeHunk: false, hunkHeader: null } },
    });
    const snapshot = (made.value as { snapshot: { symbol?: unknown; lines: { number: number; text: string; selected: boolean }[] } }).snapshot;
    expect(snapshot.symbol, 'the lexical rule names the method around the line').toEqual({ name: 'clear', kind: 'method', line: 9, how: 'lexical' });
    expect(snapshot.lines.find((line) => line.selected), 'the selected line comes from the text').toMatchObject({ number: 10, text: '    this.total = 0;' });

    const inside = await invoke('review_thread', { action: 'create', changesetId: unit.id, anchor: { level: 'line', file: fileOf('src/cart.ts'), side: 'new', startLine: 6, endLine: 6 }, body: 'And the error?' });
    expect((inside.value as { snapshot: { symbol?: unknown } }).snapshot.symbol, 'a line inside a hunk gets the symbol too, found by the rule and not by git\'s section').toMatchObject({ name: 'add', how: 'lexical' });
  });
});
