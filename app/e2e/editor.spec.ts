import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * The editor of 0047 in the real app with hidden windows: Monaco loads at the first editor under the page's policy, follows the
 * theme, and asks for nothing outside `file:`; spoofed text shows its marks; links and images in a code file and in a mounted
 * Markdown file load nothing;
 * a mounted code file opens in the file pane and a Markdown file in the note view of the mount; and the entry "Open files" of a
 * worktree agent's tree menu opens its worktree read-only while the agent works, with the save refused in main, and refuses a file
 * over the size limit; a review diff shows a change of trailing whitespace alone. Everything runs
 * on the real module graph: mounts through the quiet dialogs of the hidden run (`__agideDialogs`), the swarm on the stream-json
 * fake CLI. Every click is a mouse click; the keyboard types text and moves the caret.
 */
const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude-dispatch.mjs');
const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test.invalid' };

/** Bidirectional overrides and isolates, a zero-width space and a Cyrillic letter in an identifier (Trojan source). */
const TROJAN = [
  'const accessLevel = "user";',
  'if (accessLevel != "user‮ ⁦// Check if admin⁩ ⁦") {',
  '  console.log("You are an admin.");',
  '}',
  'const pаssword = "x";',
  'const zero​width = 1;',
  '',
].join('\n');
const HOSTILE = [
  '<img src="https://example.invalid/pixel.png" onerror="document.title = \'ran\'">',
  '<script>document.title = "ran"</script>',
  '',
  'A [script link](javascript:document.title="ran") and a [command link](command:workbench.action.quit).',
  '',
  '![a picture](https://example.invalid/picture.png)',
  '',
].join('\n');
const CODE_WITH_LINKS = `// See https://example.invalid/docs and javascript:alert(1) and command:workbench.action.quit\n${HOSTILE.split('\n').map((line) => `// ${line}`).join('\n')}\nexport const x = 1;\n`;

let root: string;
let app: ElectronApplication | undefined;
let page: Page;
let requests: string[];
let consoleLines: string[];

test.beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agide-editor-')));
});
test.afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(root);
  }
});

async function launch(): Promise<void> {
  const dataDir = join(root, 'data');
  mkdirSync(join(root, 'cwd'), { recursive: true });
  app = await electron.launch({
    args: [MAIN],
    env: {
      ...process.env,
      AGIDE_HIDDEN: '1',
      AGIDE_USER_DATA: dataDir,
      AGIDE_CLAUDE_BIN: FAKE,
      AGIDE_SESSION_CWD: join(root, 'cwd'),
      AGIDE_TASK_BASE: join(root, 'agide'),
      FAKE_CLAUDE_STATE: join(root, 'fake-state'),
      FAKE_CLAUDE_RECORD: join(root, 'launches.jsonl'),
      CLAUDE_CONFIG_DIR: join(root, 'claude-config'),
    },
  });
  page = await app.firstWindow();
  // The listener is in place before the first script of the page: it is added to every load, and the window loads again.
  // It sees the violations of the document; a worker reports its own on the worker's global scope, which the bundle scan
  // (`pnpm check:bundle`) covers.
  await page.addInitScript(`
    globalThis.__violations = [];
    document.addEventListener('securitypolicyviolation', (event) => globalThis.__violations.push(event.violatedDirective + ' ' + event.blockedURI));
  `);
  requests = [];
  consoleLines = [];
  page.on('request', (request) => requests.push(request.url()));
  page.on('console', (message) => consoleLines.push(message.text()));
  await page.reload();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  expect(await violations(), 'no policy violation while the page starts').toEqual([]);
}

async function invoke<T = unknown>(id: string, input: unknown = {}): Promise<T> {
  const result = await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const);
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value as T;
}
async function attempt(id: string, input: unknown): Promise<{ ok: boolean; error?: { code: string; details?: { reason?: string } } }> {
  return page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const) as Promise<{ ok: boolean; error?: { code: string } }>;
}

const id = (testId: string): Locator => page.getByTestId(testId);
const item = (title: string | RegExp): Locator => page.getByRole('treeitem', { name: title, exact: typeof title === 'string' }).first();
const row = (path: string): Locator => page.locator(`[data-testid="mount-row"][data-path="${path}"]`);
const fileEditor = (): Locator => id('file-editor').locator('.monaco-editor').first();
const violations = (): Promise<string[]> => page.evaluate(() => (globalThis as unknown as { __violations: string[] }).__violations);
const outside = (): string[] => requests.filter((url) => !url.startsWith('file:'));
const loadedMonaco = (): string[] => requests.filter((url) => /\/(monacoModules|editor\.api|editor\.worker)-/.test(url));

async function ensureExpanded(title: string | RegExp): Promise<void> {
  const node = item(title);
  await expect(node, `${String(title)} is in the tree`).toBeVisible();
  if ((await node.getAttribute('aria-expanded')) !== 'true') await node.dblclick();
  await expect(node, `${String(title)} is expanded`).toHaveAttribute('aria-expanded', 'true');
}

/** A folder "Work" with a mount of `<root>/vault`, made through the quiet mount dialog. */
async function mountVault(files: Readonly<Record<string, string>>): Promise<void> {
  const vault = join(root, 'vault');
  mkdirSync(vault, { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(vault, path), text);
  const folder = await invoke<{ id: string }>('ui_create_folder', { title: 'Work' });
  await app!.evaluate((_electron, path) => (globalThis as unknown as { __agideDialogs: { answers: string[] } }).__agideDialogs.answers.push(path), vault);
  await invoke('mount_create', { parentId: folder.id });
  await ensureExpanded('Work');
  await expect(item('vault'), 'the mount is a leaf of the folder').toBeVisible();
  await item('vault').click();
  await expect(id('mount-view'), 'the mount view shows').toBeVisible();
}

/** The editor's background and the value of a token, both as the page computes them. */
async function backgroundAndToken(token: string): Promise<{ background: string; token: string }> {
  return page.evaluate(`(() => {
    const background = document.querySelector('[data-testid="file-editor"] .monaco-editor-background');
    const probe = document.createElement('div');
    probe.style.backgroundColor = 'var(${token})';
    document.body.append(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { background: background === null ? '' : getComputedStyle(background).backgroundColor, token: value };
  })()`);
}

async function applyTheme(themeId: string): Promise<void> {
  const { revision } = await invoke<{ revision: number }>('theme_list', {});
  await invoke('theme_apply', { id: themeId, expectedRevision: revision });
}

test('loads Monaco at the first editor under the page policy, follows the theme switch, and asks for nothing outside file:', async () => {
  await launch();
  await applyTheme('agide-light');
  expect(loadedMonaco(), 'Monaco is not loaded before an editor opens').toEqual([]);
  await mountVault({ 'main.ts': 'export const greeting = "hello";\n', 'readme.md': '# Read me\n' });

  await row('main.ts').click();
  await expect(id('file-open'), 'the code file opens in the file pane').toHaveAttribute('data-path', 'main.ts');
  await expect(fileEditor().locator('.view-lines'), 'Monaco drew the text').toContainText('greeting');
  await expect.poll(loadedMonaco, { message: 'the Monaco modules and the editor worker came from files of the build' }).toEqual(
    expect.arrayContaining([expect.stringMatching(/\/monacoModules-/), expect.stringMatching(/\/editor\.api-/), expect.stringMatching(/\/editor\.worker-/)]),
  );

  const light = await backgroundAndToken('--agide-surface-content');
  expect(light.background, 'the editor background is the content surface token in light').toBe(light.token);
  await applyTheme('agide-dark');
  await expect.poll(async () => (await backgroundAndToken('--agide-surface-content')).token, { message: 'the token turned dark' }).not.toBe(light.token);
  await expect.poll(async () => { const now = await backgroundAndToken('--agide-surface-content'); return now.background === now.token ? now.background : `${now.background} against ${now.token}`; }, { message: 'the editor follows the switch to dark' }).not.toBe(light.background);
  const dark = await backgroundAndToken('--agide-surface-content');
  expect(dark.background, 'the editor background is the content surface token in dark').toBe(dark.token);

  expect(await violations(), 'no policy violation in the document from the page start, the editor or the theme switch').toEqual([]);
  expect(consoleLines.filter((line) => /Content Security Policy|Refused to/i.test(line)), 'no refusal in the console').toEqual([]);
  expect(requests.length, 'the page requests were recorded').toBeGreaterThan(0);
  expect(outside(), 'no request leaves file:').toEqual([]);
});

test('marks spoofed text, and links and images in a code file and in a note load nothing', async () => {
  await launch();
  await mountVault({ 'trojan.ts': TROJAN, 'links.ts': CODE_WITH_LINKS, 'hostile.md': HOSTILE });
  const windows = app!.windows().length;
  const title = await page.title();
  const url = page.url();

  await row('trojan.ts').click();
  await expect(id('file-open'), 'the Trojan-source file opens').toHaveAttribute('data-path', 'trojan.ts');
  await expect(fileEditor().locator('.view-lines'), 'Monaco drew the text').toContainText('accessLevel');
  await expect(fileEditor().locator('.unicode-highlight'), 'the confusable letter and the invisible character are highlighted').not.toHaveCount(0);
  await expect(fileEditor().locator('.mtkcontrol'), 'the bidirectional controls are drawn as control characters').not.toHaveCount(0);

  await page.locator('[data-testid="file-entry"][data-path="links.ts"]').click();
  await expect(id('file-open'), 'the code file with links opens').toHaveAttribute('data-path', 'links.ts');
  await expect(fileEditor().locator('.view-lines'), 'the links are text').toContainText('example.invalid');
  // With links on, Monaco's link detector asks the editor worker as soon as a model is set (its debounce applies to edits
  // only); on this build the answer comes within tens of milliseconds. With links off it never asks. Monaco gives no sign
  // that the detector is off, so the count is read for four seconds, which covers a slow worker.
  for (const end = Date.now() + 4_000; Date.now() < end; await page.waitForTimeout(250)) {
    expect(await fileEditor().locator('.detected-link, .detected-link-active').count(), 'Monaco detects no link').toBe(0);
  }

  await ensureExpanded('Work');
  await row('hostile.md').click();
  // The file pane is in front of the surface host in the same group; the host's tab brings the mount's view back.
  await page.getByRole('tab', { name: 'Surface host' }).click();
  await expect(id('mount-file'), 'the Markdown file shows in the note view of the mount').toHaveAttribute('data-path', 'hostile.md');
  const preview = id('note-preview');
  await expect(preview, 'rendered, as the mount is read-only').toBeVisible();
  await expect(preview.locator('img, script, iframe, object, embed'), 'no element that loads anything').toHaveCount(0);
  await expect(preview, 'the HTML shows as text').toContainText('<img src="https://example.invalid/pixel.png"');
  await expect(id('note-image'), 'the image is its alt text and address').toContainText('[image: a picture] https://example.invalid/picture.png');
  await expect(id('note-dead-link'), 'the script and command links are text with their destinations').toHaveCount(2);
  await expect(preview.locator('a[href]'), 'no anchor carries an address').toHaveCount(0);
  for (const link of await id('note-dead-link').all()) await link.click();

  await page.waitForTimeout(500);
  expect(await page.title(), 'no script of the text ran').toBe(title);
  expect(page.url(), 'the page did not navigate').toBe(url);
  expect(app!.windows().length, 'no window opened').toBe(windows);
  expect(await violations(), 'no policy violation').toEqual([]);
  expect(outside(), 'no request leaves file:').toEqual([]);
});

test('opens a mounted code file in the file pane and a mounted Markdown file in the note view of the mount', async () => {
  await launch();
  await mountVault({ 'main.ts': 'export const fromMount = 1;\n', 'readme.md': '# Read me\n\nsome text\n' });
  await row('readme.md').click();
  await expect(id('mount-file'), 'Markdown opens in the note view of the mount').toHaveAttribute('data-path', 'readme.md');
  await expect(id('note-preview').locator('h1'), 'rendered as Markdown').toHaveText('Read me');
  await expect(id('file-pane'), 'no file pane for Markdown').toHaveCount(0);

  await row('main.ts').click();
  await expect(id('file-pane'), 'the code file opens the file pane').toBeVisible();
  await expect(id('file-root'), 'the pane names the mount').toContainText('Mounted folder');
  await expect(id('file-open'), 'with the file open').toHaveAttribute('data-path', 'main.ts');
  await expect(fileEditor().locator('.view-lines'), 'in the editor').toContainText('fromMount');
  await expect(id('file-save'), 'a read-only mount saves nothing').toBeDisabled();
});

test('opens a worktree agent\'s files from the tree menu, read-only while the agent works with the save refused in main, saves after it stops, and refuses a file over the size limit', async () => {
  test.setTimeout(120_000);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'price.ts'), 'export const price = (base: number): number => base;\n');
  // Over the editor's limit of 5 MB.
  writeFileSync(join(repo, 'big.txt'), 'x'.repeat(6 * 1024 * 1024));
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  await launch();

  const project = await invoke<{ id: string }>('ui_create_folder', { title: 'Project' });
  const started = await invoke<{ swarmId: string }>('swarm_start', {
    parentFolderId: project.id,
    definition: { version: 1, goal: 'Edit prices', repository: { path: repo, base: 'main' }, budget: { usdTotal: 1 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: '/sleep 600000' }] },
  });
  const swarmId = started.swarmId;
  const agentState = async (): Promise<string | undefined> => (await invoke<{ agents: { name: string; state: string; cwd?: string }[] }>('swarm_status', { swarmId })).agents[0]?.state;
  await expect.poll(agentState, { message: 'the agent runs', timeout: 30_000 }).toBe('running');

  await ensureExpanded('Project');
  await ensureExpanded(/^Edit prices/);
  await item(/^worker/).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open files', exact: true }).click();
  await expect(id('file-pane'), 'the entry opens the file pane').toBeVisible();
  await expect(id('file-root'), 'on the worktree of the agent').toHaveText('Worktree of worker');
  await page.locator('[data-testid="file-entry"][data-path="price.ts"]').click();
  await expect(id('file-open'), 'the file opens').toHaveAttribute('data-path', 'price.ts');
  await expect(page.locator('[data-testid="file-banner"][data-kind="read_only"]'), 'read-only while the agent works').toHaveAttribute('data-reason', 'agent_working');
  await expect(id('file-save'), 'no save while the agent works').toBeDisabled();

  const worktree = (await invoke<{ agents: { cwd?: string }[] }>('swarm_status', { swarmId })).agents[0]?.cwd ?? '';
  const before = readFileSync(join(worktree, 'price.ts'), 'utf8');
  const sha256 = createHash('sha256').update(before).digest('hex');
  const refused = await attempt('file_write', { root: { kind: 'worktree', swarmId, agent: 'worker' }, path: 'price.ts', text: 'late\n', expectedSha256: sha256 });
  expect(refused, 'main refuses the write while the agent works, whatever the window sends').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'agent_working' } } });
  expect(readFileSync(join(worktree, 'price.ts'), 'utf8'), 'the file is as the agent left it').toBe(before);

  await invoke('swarm_stop', { swarmId });
  await expect.poll(agentState, { message: 'the agent stopped' }).toBe('stopped');
  await expect(page.locator('[data-testid="file-banner"][data-kind="read_only"]'), 'the read-only banner goes when the agent stops').toHaveCount(0);
  await fileEditor().click();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type('// edited by the user\n');
  await expect(id('file-dirty'), 'the change is marked').toBeVisible();
  await id('file-save').click();
  await expect(id('file-dirty'), 'clean after the save').toHaveCount(0);
  expect(readFileSync(join(worktree, 'price.ts'), 'utf8'), 'the worktree holds the edit').toBe(`${before}// edited by the user\n`);
  const edits = await invoke<{ path: string }[]>('file_user_edits', { swarmId, agent: 'worker' });
  expect(edits.map((edit) => edit.path), 'the save is a user edit that the review shows').toEqual(['price.ts']);

  await page.locator('[data-testid="file-entry"][data-path="big.txt"]').click();
  await expect(id('file-unavailable'), 'a file over the size limit of the editor does not open').toContainText('This file is too large to open');
  await expect(id('file-open'), 'no editor for it').toHaveCount(0);
});

test('shows a change of trailing whitespace alone as a change in the review diff', async () => {
  test.setTimeout(120_000);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  // The fake CLI writes the text of its step without the spaces at the end of the line, so the agent's only change is
  // the removal of the trailing spaces of the base.
  writeFileSync(join(repo, 'price.ts'), 'export const price = 1;   ');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  await launch();

  const project = await invoke<{ id: string }>('ui_create_folder', { title: 'Project' });
  const { swarmId } = await invoke<{ swarmId: string }>('swarm_start', {
    parentFolderId: project.id,
    definition: { version: 1, goal: 'Tidy prices', repository: { path: repo, base: 'main' }, budget: { usdTotal: 1 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: '/write price.ts export const price = 1;\n/text tidied' }] },
  });
  const newest = async (): Promise<{ id: string; state: string } | undefined> => (await invoke<{ changesets: { id: string; state: string }[] }>('review_list', { swarmId, limit: 10 })).changesets[0];
  await expect.poll(async () => (await newest())?.state, { message: 'the changeset waits for a person', timeout: 60_000 }).toBe('awaiting_human');
  const files = (await invoke<{ files: { newPath: string | null; additions?: number }[] }>('review_get', { changesetId: (await newest())!.id })).files;
  expect(files.map((file) => file.newPath), 'the capture holds the whitespace change').toEqual(['price.ts']);

  await ensureExpanded('Project');
  await ensureExpanded(/^Tidy prices/);
  await item(/^worker/).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Review work', exact: true }).click();
  await id('review-open').first().click();
  await id('review-file-open').first().click();
  await expect(page.locator('[data-testid="diff-view"] .monaco-diff-editor'), 'the diff editor shows the file').toHaveCount(1);
  await expect(page.locator('[data-testid="diff-view"] .editor.original .view-lines'), 'the old side is drawn').toContainText('price');
  await expect
    .poll(() => page.locator('[data-testid="diff-view"] :is(.line-delete, .line-insert, .char-delete, .char-insert)').count(), { message: 'the diff marks the whitespace change', timeout: 10_000 })
    .toBeGreaterThan(0);
});
