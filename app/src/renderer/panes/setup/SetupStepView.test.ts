// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { click, setValue } from '../../testing/dom';
import type { Rendered } from '../../testing/render';
import type { FakeApi } from '../../testing/fakeApi';
import { resetSetupStore } from './setupStore';
import { buttonByText, byTestId, calls, mountStep, setupStatus } from './setupFake.setup';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  resetSetupStore();
  document.body.innerHTML = '';
});

async function mount(...args: Parameters<typeof mountStep>) {
  ({ fake, rendered } = await mountStep(...args));
}

/** The controls Tab reaches, in document order, named by their label or text. */
const tabStops = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('button, input, textarea, select, [tabindex]')]
    .filter((element) => !(element as HTMLButtonElement).disabled && element.getAttribute('tabindex') !== '-1' && !element.closest('[hidden]'))
    .map((element) => element.getAttribute('aria-label') ?? (element as HTMLInputElement).labels?.[0]?.textContent ?? element.textContent ?? '');

describe('the shared header and footer of a step', () => {
  it('shows the title, a state chip, one sentence of what the step does and the footer actions', async () => {
    await mount('git', setupStatus());
    expect(document.querySelector('h2')?.textContent, 'title').toBe('Set the git identity');
    expect(byTestId('setup-state')?.textContent, 'chip').toBe('Open');
    expect(byTestId('setup-step')?.textContent, 'what the step does').toContain('Name and e-mail address that the commits of this profile carry.');
    expect(byTestId('setup-skip')?.textContent, 'skip offered').toBe('Skip this step');
    expect(byTestId('setup-check'), 'git has no check').toBeNull();
  });

  it('names the section by its title for assistive technology', async () => {
    await mount('git', setupStatus());
    const section = byTestId('setup-step')!;
    expect(document.getElementById(section.getAttribute('aria-labelledby')!)?.textContent, 'the section is labelled by the title').toBe('Set the git identity');
  });

  it('dismisses the reminder of the step through the inbox command when Skip is pressed', async () => {
    await mount('git', setupStatus());
    await click(byTestId('setup-skip')!);
    expect(calls(fake, 'inbox_resolve'), 'the inbox command of the item card').toEqual([{ itemId: 'item-git', resolution: 'dismissed' }]);
  });

  it('shows the answer of a refused skip', async () => {
    await mount('git', setupStatus(), { inbox_resolve: { ok: false, error: { code: 'failed', message: 'no item' } } });
    await click(byTestId('setup-skip')!);
    expect(document.querySelector('[role="alert"]')?.textContent, 'the refusal').toBe('no item');
  });

  it('offers no skip for a skipped step, and shows the Skipped chip', async () => {
    await mount('git', setupStatus({ git: { state: 'skipped', itemId: undefined } }));
    expect(byTestId('setup-state')?.textContent, 'chip').toBe('Skipped');
    expect(byTestId('setup-skip'), 'nothing left to skip').toBeNull();
  });

  it('shows the Done chip and no footer and no form for a done step', async () => {
    await mount('git', setupStatus({ git: { state: 'done' } }));
    expect(byTestId('setup-state')?.textContent, 'chip').toBe('Done');
    expect(byTestId('setup-skip'), 'no skip').toBeNull();
    expect(document.querySelector('form'), 'no form').toBeNull();
    expect(document.querySelector('input'), 'no field').toBeNull();
    expect(byTestId('setup-step')?.textContent, 'what was done').toContain('The git identity is set');
  });

  it('runs the check of the login and GitHub steps and takes the new status', async () => {
    await mount('login', setupStatus(), { setup_check: setupStatus({ login: { state: 'done' } }) });
    await click(byTestId('setup-check')!);
    expect(calls(fake, 'setup_check'), 'only this step is checked').toEqual([{ steps: ['login'] }]);
    expect(byTestId('setup-state')?.textContent, 'the chip follows the answer').toBe('Done');
    expect(byTestId('setup-check'), 'a done step has no check').toBeNull();
  });

  it('shows a refused check and the detail line of the step', async () => {
    await mount('github', setupStatus({ github: { detail: 'The gh tool was not found on this computer.' } }), { setup_check: { ok: false, error: { code: 'failed', message: 'gh failed' } } });
    expect(byTestId('setup-step')?.textContent, 'detail of the check').toContain('The gh tool was not found on this computer.');
    await click(byTestId('setup-check')!);
    expect(document.querySelector('[role="alert"]')?.textContent, 'refusal').toBe('gh failed');
  });

  it('shows a leaf of a step that the status does not list as not needed, with no form', async () => {
    await mount('copy', setupStatus({}, { steps: setupStatus().steps.filter((candidate) => candidate.id !== 'copy') }));
    const view = byTestId('setup-unknown-step');
    expect(view?.textContent, 'the words').toContain('Not needed for this profile.');
    expect([document.querySelector('form'), document.querySelector('button')], 'no form and no action').toEqual([null, null]);
  });

  it('says so for a step that is not part of the setup, and while the status is unknown', async () => {
    await mount('git', setupStatus({}, { steps: [] }));
    expect(byTestId('setup-unknown-step'), 'no such step').not.toBeNull();
    await rendered!.unmount();
    ({ fake, rendered } = await mountStep('git', undefined as never, { setup_status: { ok: false, error: { code: 'failed', message: 'x' } } }));
    expect(byTestId('setup-loading')?.textContent, 'loading text').toBe('Loading…');
  });

  it('turns done when setup.changed says so, without a new read', async () => {
    await mount('git', setupStatus());
    await act(async () => fake.emit({ type: 'setup.changed', status: setupStatus({ git: { state: 'done' } }) }));
    expect(byTestId('setup-state')?.textContent, 'chip follows the event').toBe('Done');
    expect(calls(fake, 'setup_status'), 'one read for the window').toHaveLength(1);
  });
});

const started = { sessionId: 's1', leafId: 'leaf-session', reused: false };
const layoutWith = (side: boolean) => ({ layout: { instances: { main: { bindings: { node: { context: 'node.current' } } }, ...(side ? { side: { bindings: { node: { context: 'node.secondary' } } } } : {}) } } });

describe('the login step', () => {
  it('starts the login terminal with the primary Sign in button', async () => {
    await mount('login', setupStatus(), { setup_login_start: started, layout_get: layoutWith(true) });
    const button = byTestId('setup-login-start')!;
    expect(button.textContent, 'label').toBe('Sign in');
    expect(button.getAttribute('data-variant'), 'primary').toBe('primary');
    await click(button);
    expect(calls(fake, 'setup_login_start'), 'the command').toEqual([{}]);
    expect(byTestId('setup-step')?.textContent, 'what happens next').toContain('opens a terminal for this profile next to this view');
    expect(calls(fake, 'ui_focus_node'), 'a layout with a side host shows the session there, so nothing else is focused').toEqual([]);
  });

  it('takes the main surface for the terminal when the layout has no side host', async () => {
    await mount('login', setupStatus(), { setup_login_start: started, layout_get: layoutWith(false), ui_focus_node: {} });
    await click(byTestId('setup-login-start')!);
    expect(calls(fake, 'ui_focus_node'), 'the session leaf is focused').toEqual([{ nodeId: 'leaf-session' }]);
  });

  it('says to sign in in the terminal next to the view while the login session runs', async () => {
    const nodes = [
      { kind: 'leaf', id: 'leaf-login', parentId: 'folder-setup', title: 'Sign in to Claude', order: 0, surfaceType: 'profile-setup', surfaceId: 'login' },
      { kind: 'leaf', id: 'leaf-session', parentId: 'folder-setup', title: 'Claude login', order: 1, surfaceType: 'claude-session', surfaceId: 's1' },
    ];
    await mount('login', setupStatus(), { ui_list_tree: { nodes }, session_list: [{ id: 's1', status: 'idle' }], setup_login_start: { ...started, reused: true }, layout_get: layoutWith(true) });
    expect(byTestId('setup-login-running')?.textContent, 'the instruction').toContain('Sign in in the terminal next to this view');
    expect(byTestId('setup-login-running')?.textContent, 'it turns done by itself').toContain('turns done by itself');
    expect(byTestId('setup-login-start')?.textContent, 'the button shows the terminal again').toBe('Show the terminal');
    await click(byTestId('setup-login-start')!);
    expect(calls(fake, 'setup_login_start'), 'the same command shows the running session').toEqual([{}]);
  });

  it('points at the tree leaf of the terminal while the login session runs in a layout without a side host', async () => {
    const nodes = [{ kind: 'leaf', id: 'leaf-session', parentId: 'folder-setup', title: 'Claude login', order: 1, surfaceType: 'claude-session', surfaceId: 's1' }];
    await mount('login', setupStatus(), { ui_list_tree: { nodes }, session_list: [{ id: 's1', status: 'idle' }], layout_get: layoutWith(false) });
    expect(byTestId('setup-login-running')?.textContent, 'the instruction names the leaf').toContain('"Claude login", which is in the tree');
  });

  it('offers Sign in again when the login session has exited without a sign-in', async () => {
    const nodes = [{ kind: 'leaf', id: 'leaf-session', parentId: 'folder-setup', title: 'Claude login', order: 1, surfaceType: 'claude-session', surfaceId: 's1' }];
    await mount('login', setupStatus(), { ui_list_tree: { nodes }, session_list: [{ id: 's1', status: 'exited' }] });
    expect(byTestId('setup-login-running'), 'no running notice').toBeNull();
    expect(byTestId('setup-login-start')?.textContent, 'sign in again').toBe('Sign in');
  });

  it('says that the user is signed in and can close the terminal once the step is done', async () => {
    await mount('login', setupStatus());
    await act(async () => fake.emit({ type: 'setup.changed', status: setupStatus({ login: { state: 'done' } }) }));
    expect(byTestId('setup-step')?.textContent, 'done text').toContain('Signed in. You can close the terminal.');
    expect(byTestId('setup-login-start'), 'no button').toBeNull();
  });

  it('says that a terminal runs when the newest login session runs, although an earlier one exited', async () => {
    const nodes = [
      { kind: 'leaf', id: 'leaf-old', parentId: 'folder-setup', title: 'Claude login', order: 1, surfaceType: 'claude-session', surfaceId: 's-old' },
      { kind: 'leaf', id: 'leaf-new', parentId: 'folder-setup', title: 'Claude login', order: 2, surfaceType: 'claude-session', surfaceId: 's-new' },
    ];
    await mount('login', setupStatus(), { ui_list_tree: { nodes }, session_list: [{ id: 's-old', status: 'exited' }, { id: 's-new', status: 'idle' }], layout_get: layoutWith(true) });
    expect(byTestId('setup-login-running'), 'the running notice').not.toBeNull();
    expect(byTestId('setup-login-start')?.textContent, 'show the terminal').toBe('Show the terminal');
  });

  it('says that no terminal runs only when every login session has exited', async () => {
    const nodes = [
      { kind: 'leaf', id: 'leaf-old', parentId: 'folder-setup', title: 'Claude login', order: 1, surfaceType: 'claude-session', surfaceId: 's-old' },
      { kind: 'leaf', id: 'leaf-new', parentId: 'folder-setup', title: 'Claude login', order: 2, surfaceType: 'claude-session', surfaceId: 's-new' },
    ];
    await mount('login', setupStatus(), { ui_list_tree: { nodes }, session_list: [{ id: 's-old', status: 'exited' }, { id: 's-new', status: 'exited' }] });
    expect(byTestId('setup-login-running'), 'no running notice').toBeNull();
    expect(byTestId('setup-login-start')?.textContent, 'sign in').toBe('Sign in');
  });

  it('ignores a session leaf of another folder', async () => {
    const nodes = [{ kind: 'leaf', id: 'leaf-other', parentId: 'folder-other', title: 'Claude', order: 0, surfaceType: 'claude-session', surfaceId: 's-other' }];
    await mount('login', setupStatus(), { ui_list_tree: { nodes }, session_list: [{ id: 's-other', status: 'idle' }] });
    expect(byTestId('setup-login-running'), 'not the login terminal').toBeNull();
  });

  it('looks for the terminal in the setup folder, not beside its own leaf that lies in another folder', async () => {
    const beside = { kind: 'leaf', id: 'leaf-agent', parentId: 'folder-setup', title: 'Claude', order: 1, surfaceType: 'claude-session', surfaceId: 's-agent' };
    const terminal = { kind: 'leaf', id: 'leaf-session', parentId: 'folder-made', title: 'Claude login', order: 1, surfaceType: 'claude-session', surfaceId: 's1' };
    const session_list = [{ id: 's-agent', status: 'idle' }, { id: 's1', status: 'idle' }];
    const status = setupStatus({}, { folderId: 'folder-made' });
    await mount('login', status, { ui_list_tree: { nodes: [beside] }, session_list });
    expect(byTestId('setup-login-running'), 'the session of an agent beside the leaf is not the login terminal').toBeNull();
    await rendered?.unmount();
    await mount('login', status, { ui_list_tree: { nodes: [beside, terminal] }, session_list });
    expect(byTestId('setup-login-running'), 'the terminal in the setup folder is').not.toBeNull();
  });

  it('knows no terminal while there is no setup folder', async () => {
    const nodes = [{ kind: 'leaf', id: 'leaf-top', parentId: null, title: 'Claude', order: 0, surfaceType: 'claude-session', surfaceId: 's-top' }];
    const { folderId: _none, ...status } = setupStatus();
    await mount('login', status, { ui_list_tree: { nodes }, session_list: [{ id: 's-top', status: 'idle' }] });
    expect(byTestId('setup-login-running'), 'a session at the top level is not the login terminal').toBeNull();
  });

  it.each([
    ['closed', { type: 'session.closed', sessionId: 's1' }, 'idle', false],
    ['exited', { type: 'session.status_changed', session: { id: 's1', status: 'exited' } }, 'idle', false],
    ['started', { type: 'session.status_changed', session: { id: 's1', status: 'idle' } }, 'exited', true],
  ] as const)('keeps what an event said about a login session that has %s when the list comes later', async (_name, event, listed, runs) => {
    const nodes = [{ kind: 'leaf', id: 'leaf-session', parentId: 'folder-setup', title: 'Claude login', order: 1, surfaceType: 'claude-session', surfaceId: 's1' }];
    let answer!: (list: unknown) => void;
    await mount('login', setupStatus(), { ui_list_tree: { nodes }, session_list: () => new Promise((resolve) => { answer = resolve; }), layout_get: layoutWith(true) });
    await act(async () => fake.emit(event as unknown as Parameters<FakeApi['emit']>[0]));
    await act(async () => answer([{ id: 's1', status: listed }]));
    expect(byTestId('setup-login-running') !== null).toBe(runs);
  });

  it('shows the permission mode note while the step is open and when it is done', async () => {
    await mount('login', setupStatus());
    expect(byTestId('setup-permission-note')?.textContent, 'open').toContain('New sessions start in auto mode unless you choose another');
    await act(async () => fake.emit({ type: 'setup.changed', status: setupStatus({ login: { state: 'done' } }) }));
    expect(byTestId('setup-state')?.textContent, 'the step is done').toBe('Done');
    expect(byTestId('setup-permission-note')?.textContent, 'done').toContain('Change this in the profile settings.');
  });

  it('shows the refusal of the command in a notice', async () => {
    await mount('login', setupStatus(), { setup_login_start: { ok: false, error: { code: 'failed', message: 'no session' } } });
    await click(byTestId('setup-login-start')!);
    expect(document.querySelector('[role="alert"]')?.textContent, 'refusal').toBe('no session');
  });

  it('puts the sign-in button before Check again and Skip in the tab order', async () => {
    await mount('login', setupStatus());
    expect(tabStops(), 'sign in, then the footer').toEqual(['Sign in', 'Skip this step', 'Check again']);
  });
});

describe('the git step', () => {
  const fields = () => ({ name: document.querySelector<HTMLInputElement>('input[autocomplete="name"]')!, email: document.querySelector<HTMLInputElement>('input[type="email"]')! });

  it('labels its fields and keeps them before Save in the tab order', async () => {
    await mount('git', setupStatus());
    expect([...document.querySelectorAll('label')].map((label) => label.textContent), 'labels, not only placeholders').toEqual(['Name', 'E-mail']);
    expect(tabStops(), 'name, e-mail, Save, then the footer').toEqual(['Name', 'E-mail', 'Save', 'Skip this step']);
  });

  it('keeps Save blocked until both fields are filled and does not save on submit before that', async () => {
    await mount('git', setupStatus());
    const form = byTestId<HTMLFormElement>('setup-git-form')!;
    expect(byTestId('setup-git-save')?.getAttribute('aria-disabled'), 'blocked when empty').toBe('true');
    await setValue(fields().name, 'Ada');
    await act(async () => form.requestSubmit());
    expect(calls(fake, 'profile_set_git'), 'no save with one field').toEqual([]);
  });

  it('is a form whose default button is Save, so Enter in a field saves', async () => {
    await mount('git', setupStatus());
    const form = byTestId<HTMLFormElement>('setup-git-form')!;
    expect(fields().name.form, 'the name is in the form').toBe(form);
    expect(fields().email.form, 'the e-mail is in the form').toBe(form);
    expect(byTestId<HTMLButtonElement>('setup-git-save')!.type, 'Save submits').toBe('submit');
    await setValue(fields().name, 'Ada');
    await setValue(fields().email, 'ada@example.test');
    expect(byTestId('setup-git-save')?.getAttribute('aria-disabled'), 'usable when both are filled').toBeNull();
    await act(async () => form.requestSubmit());
    expect(calls(fake, 'profile_set_git'), 'saved with the values').toEqual([{ userName: 'Ada', userEmail: 'ada@example.test' }]);
  });

  it('reads the status again after a save, since a saved setting raises no setup event', async () => {
    await mount('git', setupStatus());
    await setValue(fields().name, 'Ada');
    await setValue(fields().email, 'ada@example.test');
    await click(byTestId('setup-git-save')!);
    expect(calls(fake, 'setup_status'), 'a second read').toHaveLength(2);
  });

  it('shows a refusal in a notice and keeps the fields', async () => {
    await mount('git', setupStatus(), { profile_set_git: { ok: false, error: { code: 'invalid_input', message: 'bad address' } } });
    await setValue(fields().name, 'Ada');
    await setValue(fields().email, 'ada@example.test');
    await click(byTestId('setup-git-save')!);
    expect(document.querySelector('[role="alert"]')?.textContent, 'refusal').toBe('bad address');
    expect(fields().name.value, 'the typed name stays').toBe('Ada');
  });
});

describe('the ssh step', () => {
  const fields = () => [...document.querySelectorAll<HTMLInputElement>('input')];

  it('labels both fields, says that git uses HTTPS without a key and keeps Save blocked until both are filled', async () => {
    await mount('ssh', setupStatus());
    expect([...document.querySelectorAll('label')].map((label) => label.textContent), 'labels').toEqual(['Agent socket', 'Public key file']);
    expect(byTestId('setup-step')?.textContent, 'HTTPS note').toContain('Without a key, git uses HTTPS');
    expect(byTestId('setup-ssh-save')?.getAttribute('aria-disabled'), 'blocked').toBe('true');
  });

  it('states that agents run as the user and that plain ssh and scp use the default keys, open or done', async () => {
    await mount('ssh', setupStatus());
    expect(byTestId('setup-agent-access-note')?.textContent, 'agent access, open').toContain('Agents run as your user on this computer.');
    expect(byTestId('setup-agent-access-note')?.textContent, 'what an agent can read').toContain('an agent can read what your user can read');
    expect(byTestId('setup-ssh-default-keys-note')?.textContent, 'ssh and scp, open').toBe('Plain ssh and scp outside git still use your default keys.');
    await act(async () => fake.emit({ type: 'setup.changed', status: setupStatus({ ssh: { state: 'done' } }) }));
    expect(document.querySelector('form'), 'the form is gone').toBeNull();
    expect(byTestId('setup-agent-access-note'), 'agent access, done').not.toBeNull();
    expect(byTestId('setup-ssh-default-keys-note'), 'ssh and scp, done').not.toBeNull();
  });

  it('saves the two paths with setup_set_ssh', async () => {
    await mount('ssh', setupStatus());
    await setValue(fields()[0]!, ' /run/agent.sock ');
    await setValue(fields()[1]!, '/home/me/.ssh/id.pub');
    await act(async () => byTestId<HTMLFormElement>('setup-ssh-form')!.requestSubmit());
    expect(calls(fake, 'setup_set_ssh'), 'trimmed paths').toEqual([{ agentSocket: '/run/agent.sock', publicKeyFile: '/home/me/.ssh/id.pub' }]);
    expect(calls(fake, 'setup_status'), 'status read again').toHaveLength(2);
  });

  it('does not save with an empty field, shows a refusal in a notice, and shows no form once done', async () => {
    await mount('ssh', setupStatus(), { setup_set_ssh: { ok: false, error: { code: 'invalid_input', message: 'the public key file does not exist' } } });
    await act(async () => byTestId<HTMLFormElement>('setup-ssh-form')!.requestSubmit());
    expect(calls(fake, 'setup_set_ssh'), 'nothing sent').toEqual([]);
    await setValue(fields()[0]!, '/run/agent.sock');
    await setValue(fields()[1]!, '/x/id.pub');
    await click(byTestId('setup-ssh-save')!);
    expect(document.querySelector('[role="alert"]')?.textContent, 'refusal').toBe('the public key file does not exist');
    await act(async () => fake.emit({ type: 'setup.changed', status: setupStatus({ ssh: { state: 'done' } }) }));
    expect(document.querySelector('form'), 'no form once done').toBeNull();
    expect(byTestId('setup-step')?.textContent, 'configured key').toContain('An ssh key is configured');
  });
});

describe('changing configured settings', () => {
  it.each(['git', 'ssh'] as const)('opens the %s form from a completed step', async (id) => {
    await mount(id, setupStatus({ [id]: { state: 'done' } }));
    const change = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Change');
    expect(change).toBeDefined();
    await click(change!);
    expect(document.querySelector('form')).not.toBeNull();
  });
});

it('shows an unavailable check beside a retained completed login', async () => {
  await mount('login', setupStatus({ login: { state: 'done', detail: 'The tool could not complete its check.' } }));
  expect(document.body.textContent).toContain('The tool could not complete its check.');
  expect(byTestId('setup-check')?.textContent).toBe('Check again');
  await click(byTestId('setup-check')!);
  expect(calls(fake, 'setup_check')).toEqual([{ steps: ['login'] }]);
});
