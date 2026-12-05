// The editor phase of `pnpm visual-check` (0047): a mounted code file in the file pane in the light and the dark theme, a file
// with Trojan-source text and its marks, a Markdown file with HTML, script and command links and an image in the note view of the
// mount, and the worktree of a working agent opened from the tree menu, read-only with its banner, then writable after the agent
// stopped with an unsaved edit. Everything runs on the real module graph: the mount through the quiet dialogs of the hidden run,
// the swarm agent on the stream-json fake CLI. Owner: 0047 i-editor.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeApp, createFolder, invoke, shoot, sleep, startApp, value } from './harness.mjs';

const DISPATCH = fileURLToPath(new URL('../../../e2e/fixtures/fake-claude-dispatch.mjs', import.meta.url));
const IDENTITY = { GIT_AUTHOR_NAME: 'Visual check', GIT_AUTHOR_EMAIL: 'visual.invalid', GIT_COMMITTER_NAME: 'Visual check', GIT_COMMITTER_EMAIL: 'visual.invalid' };

const CODE = [
  "import { readFile } from 'node:fs/promises';",
  '',
  '/** The retry policy of the uploader: a few tries with a growing pause. */',
  'export interface RetryPolicy {',
  '  readonly attempts: number;',
  '  readonly baseDelayMs: number;',
  '}',
  '',
  'export async function upload(path: string, policy: RetryPolicy): Promise<void> {',
  "  const body = await readFile(path, 'utf8');",
  '  for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {',
  '    if (await send(body)) return;',
  '    await pause(policy.baseDelayMs * 2 ** attempt);',
  '  }',
  "  throw new Error(`upload of ${path} failed`);",
  '}',
  '',
].join('\n');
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
  '# Links that must not act',
  '',
  '<img src="https://example.invalid/pixel.png" onerror="document.title = \'ran\'">',
  '',
  'A [script link](javascript:document.title="ran") and a [command link](command:workbench.action.quit).',
  '',
  '![a picture](https://example.invalid/picture.png)',
  '',
].join('\n');

async function applyTheme(instance, themeId) {
  const { revision } = await value(instance, 'theme_list', {});
  await value(instance, 'theme_apply', { id: themeId, expectedRevision: revision });
  await sleep(600);
}

async function expand(page, title) {
  const node = page.getByRole('treeitem', { name: title, exact: typeof title === 'string' }).first();
  await node.waitFor();
  if ((await node.getAttribute('aria-expanded')) !== 'true') await node.dblclick();
  await sleep(300);
}

export async function phaseEditor(context) {
  const instance = await startApp(context, { name: 'editor', env: { AGIDE_CLAUDE_BIN: DISPATCH, FAKE_CLAUDE_STATE: join(context.run.data, 'editor', 'fake-state') } });
  const { page, app } = instance;
  const id = (testId) => page.getByTestId(testId);
  const row = (path) => page.locator(`[data-testid="mount-row"][data-path="${path}"]`);
  const lines = () => id('file-editor').locator('.monaco-editor .view-lines').first();
  let swarmId;
  try {
    const vault = join(instance.dataDir, 'vault');
    mkdirSync(vault, { recursive: true });
    writeFileSync(join(vault, 'upload.ts'), CODE);
    writeFileSync(join(vault, 'trojan.ts'), TROJAN);
    writeFileSync(join(vault, 'links.md'), HOSTILE);
    const folderId = await createFolder(instance, 'Work');
    await app.evaluate((_electron, path) => globalThis.__agideDialogs.answers.push(path), vault);
    await value(instance, 'mount_create', { parentId: folderId });
    await applyTheme(instance, 'agide-light');
    await expand(page, 'Work');
    await page.getByRole('treeitem', { name: 'vault', exact: true }).click();
    await row('upload.ts').click();
    await lines().getByText('RetryPolicy').first().waitFor();
    await shoot(context, instance, '16-editor-code-light');
    await applyTheme(instance, 'agide-dark');
    await shoot(context, instance, '16-editor-code-dark');
    await applyTheme(instance, 'agide-light');

    await page.locator('[data-testid="file-entry"][data-path="trojan.ts"]').click();
    await lines().getByText('accessLevel').first().waitFor();
    await shoot(context, instance, '16-editor-trojan-source');

    await expand(page, 'Work');
    await row('links.md').click();
    await page.getByRole('tab', { name: 'Surface host' }).click();
    await id('note-preview').waitFor();
    await shoot(context, instance, '16-editor-mounted-markdown');

    const repo = join(instance.dataDir, 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'upload.ts'), CODE);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const project = await createFolder(instance, 'Project');
    ({ swarmId } = await value(instance, 'swarm_start', {
      parentFolderId: project,
      definition: { version: 1, goal: 'Tune the uploader', repository: { path: repo, base: 'main' }, budget: { usdTotal: 1 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: '/sleep 600000' }] },
    }));
    for (let tries = 0; tries < 100; tries += 1) {
      const status = await value(instance, 'swarm_status', { swarmId });
      if (status.agents[0]?.state === 'running') break;
      await sleep(200);
    }
    await expand(page, 'Project');
    await expand(page, /^Tune the uploader/);
    await page.getByRole('treeitem', { name: /^worker/ }).first().click({ button: 'right' });
    await shoot(context, instance, '16-editor-agent-menu');
    await page.getByRole('menuitem', { name: 'Open files', exact: true }).click();
    await page.locator('[data-testid="file-entry"][data-path="upload.ts"]').click();
    await page.locator('[data-testid="file-banner"][data-kind="read_only"]').waitFor();
    await shoot(context, instance, '16-editor-worktree-agent-working');

    await value(instance, 'swarm_stop', { swarmId });
    await page.locator('[data-testid="file-banner"][data-kind="read_only"]').waitFor({ state: 'detached' });
    await id('file-editor').locator('.monaco-editor').first().click();
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.type('// tuned by the user\n');
    await id('file-dirty').waitFor();
    await shoot(context, instance, '16-editor-worktree-unsaved');
  } finally {
    if (swarmId !== undefined) await invoke(instance, 'swarm_stop', { swarmId }).catch(() => undefined);
    await closeApp(instance);
  }
}
