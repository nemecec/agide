// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CopyPreview, CopyResult } from '../../../core/setup/copy/types';
import { click, setValue } from '../../testing/dom';
import type { FakeApi } from '../../testing/fakeApi';
import type { Rendered } from '../../testing/render';
import { resetSetupStore } from './setupStore';
import { byTestId, calls, mountStep, setupStatus } from './setupFake.setup';

let rendered: Rendered | undefined;
let fake: FakeApi;
const writeText = vi.fn(async () => undefined);
beforeEach(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true }));
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  resetSetupStore();
  document.body.innerHTML = '';
  writeText.mockClear();
});

/** A value that must never reach the screen. Derived at run time, so no secret-shaped text sits in the file. */
const hidden = Array.from({ length: 8 }, (_, round) => {
  let hash = 0x811c9dc5 + round;
  for (const char of 'copy-step-test-value') hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}).join('');

const listing = { sources: [{ path: '/home/me/.claude', label: 'Your Claude folder', origin: 'home' }, { path: '/p/work/claude', label: 'Profile Work', origin: 'profile' }] };
const previewOf = (over: Partial<CopyPreview> = {}): CopyPreview => ({
  source: '/home/me/.claude',
  target: '/p/default/claude',
  items: [
    { id: 'settings.json', kind: 'file', files: 1, bytes: 400, existsInTarget: false, skipped: [], overLimit: false },
    { id: 'skills', kind: 'directory', files: 6, bytes: 4096, existsInTarget: false, skipped: [], overLimit: false },
    { id: 'commands', kind: 'directory', files: 2, bytes: 100, existsInTarget: true, skipped: [], overLimit: false },
  ],
  settings: { envNames: [{ name: 'EDITOR', secretLike: false }, { name: 'API_TOKEN', secretLike: true }], sourcePathReferences: 2, unreadable: false },
  mcpServers: [
    { name: 'notes', transport: 'stdio', marks: [], existsInTarget: false },
    { name: 'search', transport: 'http', marks: ['headers'], existsInTarget: false },
    { name: 'build', transport: 'stdio', marks: ['env'], existsInTarget: true },
  ],
  outsideLinks: [],
  mcpUnreadable: false,
  marketplaces: [{ name: 'tools', source: 'acme/tools', command: 'claude plugin marketplace add acme/tools' }],
  plugins: [{ id: 'review@tools', command: 'claude plugin install review@tools' }, { id: 'odd@tools', note: 'Installed for one project only.' }],
  limits: { maxBytes: 50 * 1024 * 1024, maxFiles: 5000 },
  ...over,
});
const resultOf = (over: Partial<CopyResult> = {}): CopyResult => ({ copied: ['settings.json', 'skills/a/SKILL.md'], skipped: [{ path: 'skills/b', reason: 'link-loop' }], replaced: ['skills/a/SKILL.md'], sourcePathReferencesLeft: 1, hookPathsRewritten: 2, truncated: false, ...over });

async function mount(responders: Record<string, unknown> = {}, status = setupStatus()) {
  ({ fake, rendered } = await mountStep('copy', status, { setup_copy_sources: listing, setup_copy_preview: previewOf(), setup_copy_apply: resultOf(), ...responders }));
}
const preview = async () => click(byTestId('setup-copy-preview-button')!);
const box = (id: string) => byTestId(id)!;
const ticked = (id: string) => box(id).getAttribute('data-state') === 'checked';

describe('the source of the copy', () => {
  it('lists the sources as radio choices with the path in a quiet style, the first one chosen', async () => {
    await mount();
    const rows = [...document.querySelectorAll('[data-testid="setup-copy-source"]')];
    expect(rows.map((row) => row.closest('label')?.textContent), 'label then path').toEqual(['Your Claude folder/home/me/.claude', 'Profile Work/p/work/claude']);
    expect(rows[0]?.getAttribute('aria-checked'), 'the first is chosen').toBe('true');
    expect(document.querySelector('.setup-path')?.textContent, 'the path has its own style').toBe('/home/me/.claude');
    expect(byTestId('setup-copy-source-other')?.closest('label')?.textContent, 'the other folder choice').toBe('Another folder');
  });

  it('previews the chosen source with setup_copy_preview', async () => {
    await mount();
    await click(document.querySelectorAll<HTMLElement>('[data-testid="setup-copy-source"]')[1]!);
    await preview();
    expect(calls(fake, 'setup_copy_preview'), 'the second source').toEqual([{ source: '/p/work/claude' }]);
  });

  it('takes a typed folder path, chooses the other-folder option for it, and previews on Enter', async () => {
    await mount();
    const field = document.querySelector<HTMLInputElement>('input.ui-input')!;
    await setValue(field, ' /elsewhere/claude ');
    expect(byTestId('setup-copy-source-other')?.getAttribute('aria-checked'), 'typing chooses it').toBe('true');
    await act(async () => byTestId<HTMLFormElement>('setup-copy-form')!.requestSubmit());
    expect(calls(fake, 'setup_copy_preview'), 'trimmed path').toEqual([{ source: '/elsewhere/claude' }]);
  });

  it('blocks Preview while the other folder is chosen with an empty path', async () => {
    await mount({ setup_copy_sources: { sources: [] } });
    expect(byTestId('setup-copy-source-other')?.getAttribute('aria-checked'), 'only the other folder is left').toBe('true');
    expect(byTestId('setup-copy-preview-button')?.getAttribute('aria-disabled'), 'blocked').toBe('true');
    await act(async () => byTestId<HTMLFormElement>('setup-copy-form')!.requestSubmit());
    expect(calls(fake, 'setup_copy_preview'), 'nothing sent').toEqual([]);
  });

  it('shows a refused preview or listing in a notice and no checklist', async () => {
    await mount({ setup_copy_preview: { ok: false, error: { code: 'not_found', message: 'no such folder' } } });
    await preview();
    expect(document.querySelector('[role="alert"]')?.textContent, 'the refusal').toBe('no such folder');
    expect(byTestId('setup-copy-preview'), 'no checklist').toBeNull();
    await rendered!.unmount();
    await mount({ setup_copy_sources: { ok: false, error: { code: 'failed', message: 'cannot list' } } });
    expect(document.querySelector('[role="alert"]')?.textContent, 'the listing failure').toBe('cannot list');
  });

  it('drops a preview when another source is chosen', async () => {
    await mount();
    await preview();
    expect(byTestId('setup-copy-preview'), 'the checklist shows').not.toBeNull();
    await click(document.querySelectorAll<HTMLElement>('[data-testid="setup-copy-source"]')[1]!);
    expect(byTestId('setup-copy-preview'), 'the old checklist is gone').toBeNull();
  });
});

describe('the keyboard path', () => {
  it('reaches the chosen source, the other folder field, Preview and the footer in that order, and the checklist after Preview', async () => {
    await mount();
    const stops = (): string[] =>
      [...document.querySelectorAll<HTMLElement>('button, input, [tabindex]')]
        .filter((element) => !(element as HTMLButtonElement).disabled && element.getAttribute('tabindex') !== '-1' && element.getAttribute('aria-hidden') !== 'true' && !element.closest('[hidden]'))
        .map((element) => element.getAttribute('aria-label') ?? (element as HTMLInputElement).labels?.[0]?.textContent ?? element.textContent ?? '');
    expect(stops(), 'one stop for the radio group, the field, Preview, Skip').toEqual(['Source folder', 'Path of the other folder', 'Preview', 'Skip this step']);
    await preview();
    expect(stops().slice(0, 7), 'the checklist comes after Preview').toEqual(['Source folder', 'Path of the other folder', 'Preview', 'settings.json400 bytes', 'skills6 files, 4 KB', 'commands2 files, 100 bytes, already in this profile', 'notesstdio']);
  });
});

describe('the checklist', () => {
  it('ticks the items the profile does not have, and leaves an item it has unticked with the words already in this profile', async () => {
    await mount();
    await preview();
    expect(ticked('setup-copy-item-settings.json'), 'settings.json is new').toBe(true);
    expect(ticked('setup-copy-item-skills'), 'skills is new').toBe(true);
    expect(ticked('setup-copy-item-commands'), 'commands exists in the profile').toBe(false);
    expect(box('setup-copy-item-commands').closest('label')?.textContent, 'the reason').toContain('already in this profile');
  });

  it('leaves every MCP server unticked and names the marks of a server in plain words', async () => {
    await mount();
    await preview();
    expect(['notes', 'search', 'build'].map((name) => ticked(`setup-copy-server-${name}`)), 'no server ticked').toEqual([false, false, false]);
    expect(box('setup-copy-server-search').closest('label')?.textContent, 'headers').toContain('may hold secrets (headers)');
    expect(box('setup-copy-server-build').closest('label')?.textContent, 'environment variables').toContain('may hold secrets (environment variables)');
    expect(box('setup-copy-server-notes').closest('label')?.textContent, 'no marks, no warning').not.toContain('may hold secrets');
  });

  it('lists the environment names of settings.json with the secret-like ones marked, and the references into the source folder', async () => {
    await mount();
    await preview();
    const names = [...document.querySelectorAll('[data-testid="setup-copy-env"] li')].map((row) => row.textContent);
    expect(names, 'names only; the secret-like one is marked').toEqual(['EDITOR', 'API_TOKENmay hold a secret']);
    expect(byTestId('setup-copy-references')?.textContent, 'the sentence').toContain('2 places in settings.json name the source folder');
  });

  it('lists the plugin commands each with a Copy button, and says that they run in the own Terminal', async () => {
    await mount();
    await preview();
    const plugins = byTestId('setup-copy-plugins')!;
    expect(plugins.textContent, 'the Terminal sentence').toContain('They run in your own Terminal');
    expect([...plugins.querySelectorAll('.setup-command-text')].map((command) => command.textContent), 'both kinds of commands').toEqual(['claude plugin marketplace add acme/tools', 'claude plugin install review@tools']);
    expect(plugins.textContent, 'the note of a plugin without a command').toContain('Installed for one project only.');
    const copyButtons = [...plugins.querySelectorAll('button')];
    expect(copyButtons.map((button) => button.getAttribute('aria-label')), 'one button per command').toEqual(['Copy the command for Marketplace tools', 'Copy the command for Plugin review@tools']);
    await click(copyButtons[1]!);
    expect(writeText, 'the command is copied').toHaveBeenCalledWith('claude plugin install review@tools');
  });

  it('says so when the folder holds nothing to copy and when the servers file cannot be read', async () => {
    await mount({ setup_copy_preview: previewOf({ items: [], mcpServers: [], mcpUnreadable: true, marketplaces: [], plugins: [] }) });
    await preview();
    expect(byTestId('setup-copy-preview')?.textContent, 'nothing to copy').toContain('holds none of the items that can be copied');
    expect(byTestId('setup-copy-preview')?.textContent, 'servers unreadable').toContain('could not be read');
    expect(byTestId('setup-copy-plugins'), 'no plugins block').toBeNull();
  });

  it('shows names and flags only: no value of a variable, header or entry reaches the screen even when the answer carries one', async () => {
    const hostile = previewOf({
      settings: { envNames: [{ name: 'API_TOKEN', secretLike: true, value: hidden } as never], sourcePathReferences: 0, unreadable: false },
      mcpServers: [{ name: 'search', transport: 'http', marks: ['headers'], existsInTarget: false, env: { KEY: hidden }, headers: { Authorization: hidden }, url: `https://x.example/?k=${hidden}` } as never],
    });
    await mount({ setup_copy_preview: hostile });
    await preview();
    expect(document.body.textContent, 'the hidden value is not on screen').not.toContain(hidden);
    expect(document.body.innerHTML, 'nor in an attribute').not.toContain(hidden);
  });

  it('shows a settings file that is not valid JSON as such', async () => {
    await mount({ setup_copy_preview: previewOf({ settings: { envNames: [], sourcePathReferences: 0, unreadable: true } }) });
    await preview();
    expect(byTestId('setup-copy-env')?.textContent, 'unreadable note').toContain('not valid JSON');
  });
});

const outsideLinks: CopyPreview['outsideLinks'] = [
  { id: 'skills/shared', item: 'skills', name: 'shared', targetDir: '~/team/skills' },
  { id: 'skills/notes', item: 'skills', name: 'notes', targetDir: '/data/notes' },
  { id: 'agents/keys', item: 'agents', name: 'keys', targetDir: '~/.ssh', refused: 'sensitive' },
];

describe('the links out of their folder', () => {
  it('shows no section when the preview has no such link', async () => {
    await mount();
    await preview();
    expect(byTestId('setup-copy-links'), 'no section').toBeNull();
  });

  it('lists each link with its name and the folder it points to, unticked, and says why to tick only what is wanted', async () => {
    await mount({ setup_copy_preview: previewOf({ outsideLinks }) });
    await preview();
    const section = byTestId('setup-copy-links')!;
    expect(section.querySelector('legend')?.textContent, 'the section title').toBe('Links out of their folder');
    expect(section.textContent, 'the reason').toContain('copied as a copy of the files it points to, so tick only what you want in this profile');
    expect(box('setup-copy-link-skills/shared').closest('label')?.textContent, 'name and folder').toContain('sharedin skills, points to ~/team/skills');
    expect(['skills/shared', 'skills/notes', 'agents/keys'].map((id) => ticked(`setup-copy-link-${id}`)), 'none ticked by default').toEqual([false, false, false]);
  });

  it('ticks one link on its own and sends only the ticked ids to setup_copy_apply', async () => {
    await mount({ setup_copy_preview: previewOf({ outsideLinks }) });
    await preview();
    await click(box('setup-copy-link-skills/notes'));
    await click(byTestId('setup-copy-apply')!);
    expect(calls(fake, 'setup_copy_apply'), 'only the ticked link').toEqual([{ source: '/home/me/.claude', items: ['settings.json', 'skills'], mcpServers: [], outsideLinks: ['skills/notes'], replace: false }]);
  });

  it('sends an empty list when no link is ticked', async () => {
    await mount({ setup_copy_preview: previewOf({ outsideLinks }) });
    await preview();
    await click(byTestId('setup-copy-apply')!);
    expect((calls(fake, 'setup_copy_apply')[0] as { outsideLinks: unknown }).outsideLinks, 'no link').toEqual([]);
  });

  it('ticks every link that can be copied with the button, and never the refused one', async () => {
    await mount({ setup_copy_preview: previewOf({ outsideLinks }) });
    await preview();
    expect(byTestId('setup-copy-links-all')?.textContent, 'the button').toBe('Tick all that can be copied');
    await click(byTestId('setup-copy-links-all')!);
    expect(['skills/shared', 'skills/notes', 'agents/keys'].map((id) => ticked(`setup-copy-link-${id}`)), 'the two that can be copied').toEqual([true, true, false]);
    await click(byTestId('setup-copy-apply')!);
    expect((calls(fake, 'setup_copy_apply')[0] as { outsideLinks: unknown }).outsideLinks, 'the ids of those two').toEqual(['skills/shared', 'skills/notes']);
  });

  it('shows a refused link disabled with the reason, and a click does not tick it', async () => {
    await mount({ setup_copy_preview: previewOf({ outsideLinks }) });
    await preview();
    const refused = box('setup-copy-link-agents/keys');
    expect(refused.hasAttribute('disabled'), 'disabled').toBe(true);
    expect(refused.closest('label')?.textContent, 'the words').toContain('not copied: points to a folder with credentials');
    await click(refused);
    expect(ticked('setup-copy-link-agents/keys'), 'still unticked').toBe(false);
  });

  it('puts the checkboxes of the links in the tab order after the button', async () => {
    await mount({ setup_copy_preview: previewOf({ outsideLinks }) });
    await preview();
    const stops = [...document.querySelectorAll<HTMLElement>('[data-testid="setup-copy-links"] button')].filter((element) => !element.hasAttribute('disabled')).map((element) => element.getAttribute('data-testid'));
    expect(stops, 'the button, then the two checkboxes that can be ticked').toEqual(['setup-copy-links-all', 'setup-copy-link-skills/shared', 'setup-copy-link-skills/notes']);
  });

  it('forgets the ticks when a new preview is read', async () => {
    await mount({ setup_copy_preview: previewOf({ outsideLinks }) });
    await preview();
    await click(box('setup-copy-link-skills/notes'));
    await preview();
    expect(ticked('setup-copy-link-skills/notes'), 'unticked again').toBe(false);
  });
});

describe('the apply', () => {
  it('sends the ticks and the replace flag to setup_copy_apply', async () => {
    await mount();
    await preview();
    await click(box('setup-copy-server-notes'));
    await click(box('setup-copy-item-skills'));
    await click(box('setup-copy-item-commands'));
    await click(box('setup-copy-replace'));
    await click(byTestId('setup-copy-apply')!);
    expect(calls(fake, 'setup_copy_apply'), 'the input').toEqual([{ source: '/home/me/.claude', items: ['settings.json', 'commands'], mcpServers: ['notes'], outsideLinks: [], replace: true }]);
  });

  it('keeps Copy blocked while nothing is ticked', async () => {
    await mount({ setup_copy_preview: previewOf({ items: [{ id: 'skills', kind: 'directory', files: 1, bytes: 1, existsInTarget: true, skipped: [], overLimit: false }], mcpServers: [] }) });
    await preview();
    expect(byTestId('setup-copy-apply')?.getAttribute('aria-disabled'), 'blocked').toBe('true');
    await click(byTestId('setup-copy-apply')!);
    expect(calls(fake, 'setup_copy_apply'), 'nothing sent').toEqual([]);
  });

  it('shows the copy result after the status changes', async () => {
    await mount();
    await preview();
    await click(byTestId('setup-copy-apply')!);
    const result = byTestId('setup-copy-result')!;
    expect(result.textContent, 'the sentence and the step').toContain('2 entries were copied, 1 skipped, 1 replaced. Review any skipped items');
    expect(byTestId('setup-copy-copied')?.textContent, 'copied list').toContain('skills/a/SKILL.md');
    expect(byTestId('setup-copy-skipped')?.textContent, 'skipped with its reason').toContain('a link that loops');
    expect(byTestId('setup-copy-replaced')?.textContent, 'replaced list').toContain('skills/a/SKILL.md');
    expect(result.textContent, 'rewritten hook paths').toContain('2 paths to the hooks folder');
    expect(result.textContent, 'references left').toContain('These places name the old folder: settings.json');
    await act(async () => fake.emit({ type: 'setup.changed', status: setupStatus({ copy: { state: 'done' } }) }));
    expect(byTestId('setup-copy-result'), 'the result stays when the step turns done').not.toBeNull();
    expect(byTestId('setup-state')?.textContent, 'the chip is Done').toBe('Done');
  });

  it('shows the plain refusal while a session runs and keeps the checklist', async () => {
    await mount({ setup_copy_apply: { ok: false, error: { code: 'refused', message: 'Close the login terminal first: a session of this profile is running.' } } });
    await preview();
    await click(byTestId('setup-copy-apply')!);
    expect(document.querySelector('[role="alert"]')?.textContent, 'the refusal text of the command').toBe('Close the login terminal first: a session of this profile is running.');
    expect(byTestId('setup-copy-preview'), 'the checklist stays for another try').not.toBeNull();
    expect(byTestId('setup-copy-result'), 'no result').toBeNull();
  });

  it('leaves an item unticked that is over the limits, and cuts nothing in a short result', async () => {
    await mount({ setup_copy_preview: previewOf({ items: [{ id: 'skills', kind: 'directory', files: 9000, bytes: 1, existsInTarget: false, skipped: [], overLimit: true }] }), setup_copy_apply: resultOf({ truncated: true, skipped: [], replaced: [], hookPathsRewritten: 0, sourcePathReferencesLeft: 0 }) });
    await preview();
    expect(ticked('setup-copy-item-skills'), 'over the limit').toBe(false);
    await click(box('setup-copy-item-skills'));
    await click(byTestId('setup-copy-apply')!);
    expect(byTestId('setup-copy-result')?.textContent, 'the lists are cut').toContain('The lists are cut');
  });

  it('offers another copy for a completed step', async () => {
    await mount({}, setupStatus({ copy: { state: 'done' } }));
    expect(byTestId('setup-step')?.textContent, 'done text').toContain('Settings were copied. You can copy more items below.');
    expect(document.querySelector('form'), 'copy remains available').not.toBeNull();
  });
});

it.each(['radio', 'path'] as const)('discards a pending preview when the source changes through %s', async (change) => {
  let resolve!: (value: CopyPreview) => void;
  const promise = new Promise<CopyPreview>((release) => { resolve = release; });
  await mount({ setup_copy_preview: () => promise });
  await preview();
  if (change === 'radio') await click(document.querySelectorAll<HTMLElement>('[data-testid="setup-copy-source"]')[1]!);
  else await setValue(document.querySelector<HTMLInputElement>('input.ui-input')!, '/another/claude');
  await act(async () => {
    resolve(previewOf());
    await promise;
  });
  expect(byTestId('setup-copy-preview')).toBeNull();
  expect(calls(fake, 'setup_copy_apply')).toEqual([]);
  const source = change === 'radio' ? '/p/work/claude' : '/another/claude';
  fake.respond('setup_copy_preview', previewOf({ source }));
  await preview();
  await click(byTestId('setup-copy-apply')!);
  expect(calls(fake, 'setup_copy_apply')).toEqual([expect.objectContaining({ source })]);
});

describe('copy recovery', () => {
  it('keeps an empty copy visible with the selection form and retry advice', async () => {
    await mount({ setup_copy_apply: resultOf({ copied: [], replaced: [], hookPathsRewritten: 0 }) });
    await preview();
    await click(byTestId('setup-copy-apply')!);
    expect(byTestId('setup-copy-result')?.textContent).toContain('Nothing copied');
    expect(byTestId('setup-copy-result')?.textContent).not.toContain('This step is done');
    expect(byTestId('setup-copy-preview')).not.toBeNull();
  });
  it('submits the typed source when preview resolves a link', async () => {
    await mount({ setup_copy_preview: previewOf({ source: '/resolved/claude', typedSource: '/home/me/.claude' }) });
    await preview();
    await click(byTestId('setup-copy-apply')!);
    expect((calls(fake, 'setup_copy_apply')[0] as { source: string }).source).toBe('/home/me/.claude');
  });
});

it('refreshes only the settings link and preserves ticks made during the refresh', async () => {
  const linked = previewOf({ outsideLinks: [...outsideLinks, { id: 'settings.json', item: 'settings.json', name: 'settings.json', targetDir: '/elsewhere' }] });
  await mount({ setup_copy_preview: linked }); await preview();
  await click(box('setup-copy-link-skills/shared'));
  expect(calls(fake, 'setup_copy_preview')).toHaveLength(1);
  let finish!: (value: CopyPreview) => void;
  fake.respond('setup_copy_preview', () => new Promise<CopyPreview>((resolve) => { finish = resolve; }));
  await click(box('setup-copy-link-settings.json'));
  expect(box('setup-copy-apply').textContent).toBe('Reading…');
  await click(box('setup-copy-item-commands'));
  await act(async () => finish(linked));
  expect(ticked('setup-copy-item-commands')).toBe(true);
  expect(calls(fake, 'setup_copy_preview').at(-1)).toEqual({ source: linked.source, outsideLinks: ['skills/shared', 'settings.json'] });
});
it('keeps the checklist after a linked preview failure', async () => {
  await mount({ setup_copy_preview: previewOf({ outsideLinks: [{ id: 'settings.json', item: 'settings.json', name: 'settings.json', targetDir: '/elsewhere' }] }) }); await preview();
  fake.respond('setup_copy_preview', { ok: false, error: { code: 'failed', message: 'Cannot read the linked file.' } });
  await click(box('setup-copy-link-settings.json'));
  expect(byTestId('setup-copy-preview')).not.toBeNull();
  expect(document.body.textContent).toContain('Cannot read the linked file.');
});
it('clears a successful result before a refused copy', async () => {
  await mount(); await preview(); await click(box('setup-copy-apply'));
  expect(byTestId('setup-copy-result')).not.toBeNull();
  fake.respond('setup_copy_apply', { ok: false, error: { code: 'failed', message: 'Copy refused.' } });
  await click(box('setup-copy-apply'));
  expect(byTestId('setup-copy-result')).toBeNull();
  expect(document.body.textContent).toContain('Copy refused.');
});

it('explains how to copy missing files with settings again', async () => {
  await mount({ setup_copy_apply: resultOf({ missingHookFiles: ['hooks/a.sh'] }) }); await preview(); await click(box('setup-copy-apply'));
  expect(byTestId('setup-copy-result')?.textContent).toContain('Copy settings.json and these files together from here with Replace what exists');
  expect(byTestId('setup-copy-result')?.textContent).toContain('hooks/a.sh');
});
it('refreshes a settings link selected during a copy', async () => {
  const linked = previewOf({ outsideLinks: [{ id: 'settings.json', item: 'settings.json', name: 'settings.json', targetDir: '/elsewhere' }] });
  await mount({ setup_copy_preview: linked }); await preview();
  let finish!: (value: CopyResult) => void;
  fake.respond('setup_copy_apply', () => new Promise<CopyResult>((resolve) => { finish = resolve; }));
  await click(box('setup-copy-apply'));
  await click(box('setup-copy-link-settings.json'));
  await act(async () => finish(resultOf()));
  expect(calls(fake, 'setup_copy_preview').at(-1)).toEqual({ source: linked.source, outsideLinks: ['settings.json'] });
});
it('gives manual advice without a missing-file claim', async () => {
  await mount({ setup_copy_apply: resultOf({ sourcePathPlaces: ['settings.json.statusLine.command'] }) }); await preview(); await click(box('setup-copy-apply'));
  expect(byTestId('setup-copy-result')?.textContent).toContain('settings.json.statusLine.command');
  expect(byTestId('setup-copy-result')?.textContent).toContain('Change them by hand');
  expect(byTestId('setup-copy-result')?.textContent).not.toContain('Files are missing');
});

it.each(['radio', 'path'] as const)('discards the refresh of a settings link when the source changes through %s', async (change) => {
  const linked = previewOf({ outsideLinks: [{ id: 'settings.json', item: 'settings.json', name: 'settings.json', targetDir: '/elsewhere' }] });
  await mount({ setup_copy_preview: linked }); await preview();
  let finish!: (value: CopyPreview) => void;
  fake.respond('setup_copy_preview', () => new Promise<CopyPreview>((resolve) => { finish = resolve; }));
  await click(box('setup-copy-link-settings.json'));
  if (change === 'radio') await click(document.querySelectorAll<HTMLElement>('[data-testid="setup-copy-source"]')[1]!);
  else await setValue(document.querySelector<HTMLInputElement>('input.ui-input')!, '/another/claude');
  await act(async () => finish(linked));
  expect(byTestId('setup-copy-preview'), 'the checklist of the earlier source stays away').toBeNull();
  fake.respond('setup_copy_preview', previewOf());
  await preview();
  expect(byTestId('setup-copy-preview')).not.toBeNull();
});

it('keeps the source while a copy runs', async () => {
  const sources = () => [...document.querySelectorAll<HTMLElement>('[data-testid="setup-copy-source"]')].map((entry) => entry.getAttribute('aria-checked'));
  await mount(); await preview();
  const chosen = sources();
  let finish!: (value: CopyResult) => void;
  fake.respond('setup_copy_apply', () => new Promise<CopyResult>((resolve) => { finish = resolve; }));
  await click(box('setup-copy-apply'));
  await click(document.querySelectorAll<HTMLElement>('[data-testid="setup-copy-source"]')[1]!);
  expect(sources(), 'the choice while the copy runs').toEqual(chosen);
  await act(async () => finish(resultOf()));
});

it('filters choices against the refreshed preview and displays its names', async () => {
  const link = { id: 'settings.json', item: 'settings.json' as const, name: 'settings.json', targetDir: '/elsewhere' };
  await mount({ setup_copy_preview: previewOf({ outsideLinks: [...outsideLinks, link] }) }); await preview();
  await click(box('setup-copy-link-skills/shared'));
  await click(box('setup-copy-server-notes'));
  fake.respond('setup_copy_preview', previewOf({ items: previewOf().items.filter((item) => item.id === 'settings.json'), mcpServers: [], outsideLinks: [link], settings: { envNames: [{ name: 'PAGER', secretLike: false }], unreadable: false, sourcePathReferences: 0 } }));
  await click(box('setup-copy-link-settings.json'));
  expect(byTestId('setup-copy-env')?.textContent).toContain('PAGER');
  await click(box('setup-copy-apply'));
  expect(calls(fake, 'setup_copy_apply')).toEqual([expect.objectContaining({ items: ['settings.json'], mcpServers: [], outsideLinks: ['settings.json'] })]);
});
it('reads again when the settings link changes during a refresh', async () => {
  const linked = previewOf({ outsideLinks: [{ id: 'settings.json', item: 'settings.json', name: 'settings.json', targetDir: '/elsewhere' }] });
  await mount({ setup_copy_preview: linked }); await preview();
  let finish!: (value: CopyPreview) => void;
  fake.respond('setup_copy_preview', () => new Promise<CopyPreview>((resolve) => { finish = resolve; }));
  await click(box('setup-copy-link-settings.json'));
  await click(box('setup-copy-link-settings.json'));
  fake.respond('setup_copy_preview', linked);
  await act(async () => finish(linked));
  expect(calls(fake, 'setup_copy_preview')).toHaveLength(3);
  expect(calls(fake, 'setup_copy_preview').at(-1)).toEqual({ source: linked.source, outsideLinks: [] });
});
it('discards a pending preview when another-folder text changes twice', async () => {
  await mount();
  await setValue(document.querySelector<HTMLInputElement>('input.ui-input')!, '/first/folder');
  let finish!: (value: CopyPreview) => void;
  fake.respond('setup_copy_preview', () => new Promise<CopyPreview>((resolve) => { finish = resolve; }));
  await preview();
  await setValue(document.querySelector<HTMLInputElement>('input.ui-input')!, '/second/folder');
  await act(async () => finish(previewOf()));
  expect(byTestId('setup-copy-preview')).toBeNull();
});
it('clears the copy result on a fresh preview', async () => {
  await mount(); await preview(); await click(box('setup-copy-apply'));
  expect(byTestId('setup-copy-result')).not.toBeNull();
  await preview();
  expect(byTestId('setup-copy-result')).toBeNull();
});

it('applies the resolved source shown by the requested preview', async () => {
  await mount({ setup_copy_preview: previewOf({ source: '/resolved/claude' }) });
  await preview();
  expect(document.body.textContent).toContain('Copy from /resolved/claude');
  await click(byTestId('setup-copy-apply')!);
  expect(calls(fake, 'setup_copy_apply')).toEqual([expect.objectContaining({ source: '/resolved/claude' })]);
});
