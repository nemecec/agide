// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS } from '../../../../core/assistant/types';
import { builtinDefinition } from '../../../../core/coord/builtins';
import { ASSISTANT_SENDER_REASON } from '../../../../core/coord/settings';
import { chooseOption, click, setValue } from '../../../testing/dom';
import { flush, render, type Rendered } from '../../../testing/render';
import { definition, heldLease, type FakeCoordInitial } from '../../coord/testing/fakeCoordBackend';
import { folderNode, installCoord, sessionLeaf, type InstalledCoord } from '../../coord/testing/installCoord';
import { refreshAssistant } from '../../assistant/assistantStore';
import { ResourcesSection } from '../ResourcesSection';
import { endingWords } from './RemoveResourceDialog';

let rendered: Rendered | undefined;
let installed: InstalledCoord;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const desktop = definition({ id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive', rank: 2 });
const world = (): FakeCoordInitial => ({ definitions: [builtinDefinition('disk-home', '/home/u', 0), builtinDefinition('app-agents', '', 1), desktop], homeDir: '/home/u' });
const nodes = [folderNode('f1', 'Project <A>'), sessionLeaf('leaf-1', 's1', 'Builder', 'f1'), sessionLeaf('leaf-2', 's2', 'Tester', 'f1')];

async function mount(initial: FakeCoordInitial = world()): Promise<void> {
  installed = installCoord(initial, nodes);
  rendered = await render(createElement(ResourcesSection));
  await vi.waitFor(() => expect(document.querySelectorAll('[data-testid="resources-row"]').length, 'the definitions are listed').toBe(initial.definitions?.length ?? 0));
  await flush();
}

const byId = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const allById = (id: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const row = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-resource="${id}"]`)!;
const inRow = (id: string, testId: string): HTMLElement => row(id).querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
const press = async (element: HTMLElement | null | undefined): Promise<void> => {
  expect(element, 'the control is shown').toBeTruthy();
  await click(element!);
  await flush();
};
const type = async (id: string, value: string): Promise<void> => setValue(byId(id) as HTMLInputElement, value);
/** Watches the page from now on; the returned call says whether an element with this test id appeared at any moment. */
const watchFor = (id: string): (() => boolean) => {
  let seen = byId(id) !== null;
  const observer = new MutationObserver(() => {
    seen ||= byId(id) !== null;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    return seen;
  };
};
const fieldError = (id: string): string => byId(id)?.closest('.ui-field')?.querySelector('.ui-field-note[data-kind="error"]')?.textContent ?? '';

describe('the list of definitions', () => {
  it('lists the definitions in their order with what each is, and the built-ins that are off', async () => {
    await mount();
    expect(allById('resources-row').map((one) => one.dataset.resource), 'by rank').toEqual(['disk-home', 'app-agents', 'e2e-desktop']);
    expect(row('disk-home').textContent, 'the disk').toContain('Free disk of /home/u, floor 3.0 GiB, at most 20.0 GiB per lease');
    expect(allById('resources-row-off').map((one) => one.dataset.resource), 'Docker’s disk is off').toEqual(['docker-disk']);
    expect(row('app-agents').querySelector('[data-testid="resources-edit"]'), 'the count of app agents cannot change').toBeNull();
    expect(row('disk-home').querySelector('[data-testid="resources-remove"]'), 'a built-in is never removed').toBeNull();
  });

  it('moves a definition up and down', async () => {
    await mount();
    expect((inRow('disk-home', 'resources-up') as HTMLButtonElement).disabled, 'the first cannot go up').toBe(true);
    await press(inRow('e2e-desktop', 'resources-up'));
    expect(installed.coord.callsOf('resource_reorder'), 'the new order').toEqual([{ resourceIds: ['disk-home', 'e2e-desktop', 'app-agents'] }]);
    await vi.waitFor(() => expect(allById('resources-row').map((one) => one.dataset.resource), 'shown in the new order').toEqual(['disk-home', 'e2e-desktop', 'app-agents']));
    await press(inRow('disk-home', 'resources-down'));
    expect(installed.coord.callsOf('resource_reorder')[1], 'down').toEqual({ resourceIds: ['e2e-desktop', 'disk-home', 'app-agents'] });
  });

  it('names each built-in switch by its resource and shows its state in words', async () => {
    await mount();
    const on = inRow('disk-home', 'resources-builtin');
    expect(on.closest('label')?.querySelector('.coord-sr-only')?.textContent, 'the name').toBe('Use Free disk');
    expect(on.closest('label')?.querySelector('[aria-hidden="true"]')?.textContent, 'on in words').toBe('On');
    expect(inRow('docker-disk', 'resources-builtin').closest('label')?.querySelector('[aria-hidden="true"]')?.textContent, 'off in words').toBe('Off');
  });

  it('switches a built-in off after a Dialog that names the leases it ends, and on again after a Dialog', async () => {
    await mount({ ...world(), leases: [heldLease({ parts: [{ resourceId: 'disk-home', amount: 100 }] })], titles: { s1: 'Builder' } });
    await press(inRow('disk-home', 'resources-builtin'));
    expect(installed.coord.callsOf('resource_delete'), 'nothing before the answer').toEqual([]);
    expect(byId('coord-remove-dialog')?.textContent, 'it can come back').toContain('You can switch it on again here in the Resources settings.');
    expect(byId('coord-remove-dialog')?.textContent, 'the changes go').toContain('Its floor or limit and your other changes are not kept.');
    expect(byId('coord-remove-ending')?.textContent, 'the holder whose lease ends').toBe('The lease of Builder ends; the session is told.');
    await press(byId('coord-remove-confirm'));
    expect(installed.coord.callsOf('resource_delete'), 'off is a delete').toEqual([{ resourceId: 'disk-home' }]);
    await vi.waitFor(() => expect(allById('resources-row-off').map((one) => one.dataset.resource), 'off').toEqual(['disk-home', 'docker-disk']));
    expect(byId('coord-remove-dialog'), 'closed').toBeNull();
    await press(inRow('docker-disk', 'resources-builtin'));
    expect(byId('coord-builtin-on-dialog'), 'asks first').not.toBeNull();
    await press(byId('coord-builtin-on-confirm'));
    expect(installed.coord.callsOf('resource_set_builtin'), 'on').toEqual([{ resourceId: 'docker-disk', on: true }]);
    await vi.waitFor(() => expect(allById('resources-row').map((one) => one.dataset.resource), 'Docker is on').toContain('docker-disk'));
    expect(byId('coord-builtin-on-dialog'), 'closed').toBeNull();
  });

  it('says in the Dialog when the app refuses to switch a built-in on again', async () => {
    await mount();
    installed.coord.failNext('resource_set_builtin', 'failed', 'the store is busy');
    await press(inRow('docker-disk', 'resources-builtin'));
    await press(byId('coord-builtin-on-confirm'));
    expect(byId('coord-builtin-on-problem')?.textContent, 'in user words').toBe('Agide could not do this. Try again; the app log has the details.');
    expect(byId('coord-builtin-on-dialog'), 'stays open').not.toBeNull();
  });

  it('removes a definition of the user after the Dialog', async () => {
    await mount({ ...world(), leases: [heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] })] });
    await press(inRow('e2e-desktop', 'resources-remove'));
    expect(byId('coord-remove-ending')?.textContent, 'the Dialog says the lease ends').toBe('The lease of A session ends; the session is told.');
    await press(byId('coord-remove-cancel'));
    expect(installed.coord.callsOf('resource_delete'), 'kept').toEqual([]);
    await press(inRow('e2e-desktop', 'resources-remove'));
    await press(byId('coord-remove-confirm'));
    expect(installed.coord.callsOf('resource_delete'), 'removed').toEqual([{ resourceId: 'e2e-desktop' }]);
    await vi.waitFor(() => expect(byId('coord-remove-dialog'), 'the Dialog closed').toBeNull());
    expect(installed.coord.state.leases[0]?.endReason, 'its lease ended').toBe('resource_removed');
  });

  it('shows no alert while a removal or a switch-off that succeeds runs, and puts focus on the row now at its place', async () => {
    await mount({ ...world(), leases: [heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] })] });
    const seen = watchFor('coord-remove-problem');
    inRow('app-agents', 'resources-builtin').focus();
    await press(inRow('app-agents', 'resources-builtin'));
    await press(byId('coord-remove-confirm'));
    await vi.waitFor(() => expect(byId('coord-remove-dialog'), 'the switch-off Dialog closed').toBeNull());
    await vi.waitFor(() => expect(document.activeElement, 'the first control of the desktop row, now in its place').toBe(inRow('e2e-desktop', 'resources-up')));
    inRow('e2e-desktop', 'resources-remove').focus();
    await press(inRow('e2e-desktop', 'resources-remove'));
    await press(byId('coord-remove-confirm'));
    await vi.waitFor(() => expect(byId('coord-remove-dialog'), 'the remove Dialog closed').toBeNull());
    await vi.waitFor(() => expect(document.activeElement, 'the switch of the first built-in that is off, now in its place').toBe(inRow('app-agents', 'resources-builtin')));
    expect(seen(), 'no alert at any moment').toBe(false);
  });

  it('says in words which leases a removal ends, whose they are and on what else', () => {
    const lease = (holder: string, own = false, alsoOn: string[] = []) => ({ holder, own, alsoOn });
    expect(endingWords({ holders: [lease('You', true)], waiting: 0 }), 'the user’s hold').toBe('Your hold ends.');
    expect(endingWords({ holders: [lease('Builder'), lease('Tester')], waiting: 0 }), 'two holders').toBe('The leases of Builder and Tester end; the sessions are told.');
    expect(endingWords({ holders: [lease('A'), lease('B'), lease('C')], waiting: 1 }), 'three holders and a request').toBe('The leases of A, B and C end and one waiting request ends; the sessions are told.');
    expect(endingWords({ holders: [], waiting: 2 }), 'requests only').toBe('2 waiting requests end; the sessions are told.');
    expect(endingWords({ holders: [lease('Builder', false, ['Free disk', 'Phone'])], waiting: 0 }), 'a set').toBe('The lease of Builder ends; the session is told. The lease of Builder also ends on Free disk and Phone.');
    expect(endingWords({ holders: [lease('You', true, ['Phone'])], waiting: 0 }), 'the user’s set').toBe('Your hold ends. Your hold also ends on Phone.');
  });

  it('names the other resources of a lease that a removal ends', async () => {
    const phone = definition({ id: 'phone', title: 'Phone', kind: 'exclusive', rank: 3 });
    await mount({ ...world(), definitions: [...world().definitions!, phone], leases: [heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }, { resourceId: 'phone', amount: 1 }] })], titles: { s1: 'Builder' } });
    await press(inRow('e2e-desktop', 'resources-remove'));
    expect(byId('coord-remove-ending')?.textContent, 'the phone too').toBe('The lease of Builder ends; the session is told. The lease of Builder also ends on Phone.');
  });

  it('shows a refused removal in the Dialog', async () => {
    await mount();
    await press(inRow('e2e-desktop', 'resources-remove'));
    expect(byId('coord-remove-ending')?.textContent, 'nothing ends').toBe('Nobody holds it or waits for it now.');
    installed.coord.failNext('resource_delete', 'refused', 'resource e2e-desktop is the user’s; an agent cannot call it');
    await press(byId('coord-remove-confirm'));
    expect(byId('coord-remove-problem')?.textContent, 'in words, without the handler’s text').toBe('The lease or resource may have changed since you opened it. Read its current state before deciding.');
    expect(byId('coord-remove-dialog'), 'stays open').not.toBeNull();
    expect(byId('resources-problem'), 'nothing behind the Dialog').toBeNull();
  });

  it('shows a failed change and a list that cannot be read', async () => {
    await mount();
    installed.coord.failNext('resource_reorder', 'failed', 'the store is busy');
    await press(inRow('e2e-desktop', 'resources-up'));
    expect(byId('resources-problem')?.textContent, 'the failure in words').toBe('Agide could not do this. Try again; the app log has the details.');
    await rendered?.unmount();
    installed = installCoord(world(), nodes);
    installed.coord.failNext('resource_list', 'failed', 'the store is busy');
    rendered = await render(createElement(ResourcesSection));
    await vi.waitFor(() => expect(byId('resources-read-problem')?.textContent, 'a failed read').toBe('Agide could not do this. Try again; the app log has the details.'));
  });
});

describe('the definition Dialog', () => {
  it('defines an exclusive resource limited to a folder', async () => {
    await mount();
    await press(byId('resources-new'));
    await type('coord-field-title', 'Test device');
    await type('coord-field-id', 'test-device');
    await type('coord-field-advice', 'Ask before flashing');
    await chooseOption(byId('coord-field-folder-scope')!, 'The sessions in Project <A>');
    await press(byId('coord-resource-save'));
    expect(installed.coord.callsOf('resource_define'), 'the definition').toEqual([
      { definition: { id: 'test-device', title: 'Test device', kind: 'exclusive', measure: { source: 'none' }, advice: 'Ask before flashing', defaultHoldMinutes: 30, maxHoldMinutes: 120, idleReleaseMinutes: 5, yieldGraceMinutes: 2, folderId: 'f1' } },
    ]);
    await vi.waitFor(() => expect(byId('coord-resource-dialog'), 'the Dialog closed').toBeNull());
    expect(row('test-device').textContent, 'listed with its folder').toContain('sessions in Project <A>');
  });

  it('refuses the id of a built-in that is off at the Id field and sends nothing', async () => {
    await mount();
    await press(byId('resources-new'));
    await type('coord-field-title', 'My Docker');
    await type('coord-field-id', 'docker-disk');
    await press(byId('coord-resource-save'));
    expect(fieldError('coord-field-id'), 'at the id').toBe('This id belongs to a built-in resource; switch it on in the list');
    expect(installed.coord.callsOf('resource_define'), 'nothing sent').toEqual([]);
  });

  it('shows the schema’s messages at the fields and sends nothing until they are fixed', async () => {
    await mount();
    await press(byId('resources-new'));
    await type('coord-field-id', 'Bad Id');
    await press(byId('coord-kind-counted'));
    await type('coord-field-default-hold', '300');
    await type('coord-field-max-hold', '200');
    await press(byId('coord-resource-save'));
    expect(fieldError('coord-field-title'), 'a title').toBe('Required');
    expect(fieldError('coord-field-id'), 'the id rule').toBe('A lower-case id of up to 32 letters, digits and dashes, starting with a letter');
    expect(installed.coord.callsOf('resource_define'), 'nothing sent').toEqual([]);
    await type('coord-field-title', 'Runs');
    await type('coord-field-id', 'runs');
    await press(byId('coord-resource-save'));
    expect(fieldError('coord-field-capacity'), 'a counted resource needs a capacity').toBe('A counted resource that nothing measures has a capacity');
    expect(fieldError('coord-field-default-hold'), 'the default above the maximum').toBe('The default hold is not above the maximum');
    await type('coord-field-capacity', '2');
    expect(fieldError('coord-field-capacity'), 'typing clears the message').toBe('');
    await type('coord-field-default-hold', '30');
    await press(byId('coord-resource-save'));
    expect(installed.coord.callsOf('resource_define'), 'sent once fixed').toMatchObject([{ definition: { id: 'runs', kind: 'counted', unit: 'count', capacity: 2 } }]);
  });

  it('defines a measured disk with its folder and floor, and a resource that never ends for idleness', async () => {
    await mount();
    await press(byId('resources-new'));
    await type('coord-field-title', 'Scratch disk');
    await type('coord-field-id', 'scratch');
    await press(byId('coord-kind-counted'));
    await chooseOption(byId('coord-field-measure')!, 'Free disk of a folder’s volume');
    await type('coord-field-folder', 'relative/path');
    await press(byId('coord-field-idle-never'));
    await press(byId('coord-field-grace-none'));
    await press(byId('coord-resource-save'));
    expect(fieldError('coord-field-folder'), 'a full path').toBe('A full path that starts with /');
    await type('coord-field-folder', '/Volumes/scratch');
    await type('coord-field-floor', '2048');
    await press(byId('coord-resource-save'));
    expect(installed.coord.callsOf('resource_define'), 'the measured disk').toMatchObject([
      { definition: { id: 'scratch', unit: 'MiB', measure: { source: 'disk', folder: '/Volumes/scratch', floorMiB: 2048 }, idleReleaseMinutes: null, yieldGraceMinutes: null } },
    ]);
  });

  it('shows the handler’s refusal in the Dialog', async () => {
    await mount();
    await press(byId('resources-new'));
    await type('coord-field-title', 'Desktop again');
    await type('coord-field-id', 'e2e-desktop');
    await press(byId('coord-resource-save'));
    expect(fieldError('coord-field-id'), 'the taken id at its field').toBe('A resource with this id exists already');
    expect(byId('coord-resource-problem'), 'no raw message').toBeNull();
    expect(byId('coord-resource-dialog'), 'the Dialog stays').not.toBeNull();
    await press(byId('coord-resource-cancel'));
    expect(byId('coord-resource-dialog'), 'closed').toBeNull();
  });

  it('changes the floor of the built-in disk and sends only what changed', async () => {
    await mount();
    await press(inRow('disk-home', 'resources-edit'));
    expect((byId('coord-field-id') as HTMLInputElement).disabled, 'the id stays').toBe(true);
    expect((byId('coord-field-folder') as HTMLInputElement).disabled, 'the folder of a built-in stays').toBe(true);
    await type('coord-field-floor', '4096');
    await press(byId('coord-resource-save'));
    expect(installed.coord.callsOf('resource_update'), 'the change').toEqual([{ resourceId: 'disk-home', changes: { measure: { source: 'disk', folder: '/home/u', floorMiB: 4096 } } }]);
    await vi.waitFor(() => expect(row('disk-home').textContent, 'the new floor').toContain('floor 4.0 GiB'));
  });

  it('keeps the kind, the unit and what measures a resource of the user when it is changed', async () => {
    const runs = definition({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 2, rank: 3 });
    await mount({ ...world(), definitions: [...world().definitions!, runs] });
    await press(inRow('runs', 'resources-edit'));
    expect(byId('coord-field-measure')?.hasAttribute('disabled') || byId('coord-field-measure')?.getAttribute('data-disabled') !== null, 'the measure is locked').toBe(true);
    expect(byId('coord-field-unit')?.hasAttribute('disabled') || byId('coord-field-unit')?.getAttribute('data-disabled') !== null, 'the unit is locked').toBe(true);
    await type('coord-field-capacity', '3');
    await press(byId('coord-resource-save'));
    expect(installed.coord.callsOf('resource_update'), 'only the capacity').toEqual([{ resourceId: 'runs', changes: { capacity: 3 } }]);
  });

  it('suggests a limit for Docker’s disk and says it is not a measurement', async () => {
    await mount();
    await press(byId('resources-new'));
    await press(byId('coord-kind-counted'));
    await chooseOption(byId('coord-field-measure')!, 'Docker’s disk use');
    expect((byId('coord-field-limit') as HTMLInputElement).value, 'the suggested limit').toBe('51200');
    expect(byId('coord-field-limit')?.closest('.ui-field')?.textContent, 'a suggestion').toContain('50.0 GiB is a suggestion to start from, not a measurement');
  });
});

describe('the coordination settings Dialog', () => {
  it('saves the settings, the trusted senders and the CLI switch, and shows them when opened again', async () => {
    await mount();
    await press(byId('resources-settings'));
    expect((byId('coord-setting-waitSeconds') as HTMLInputElement).value, 'the default wait').toBe('115');
    const cliHelp = byId('coord-setting-cli-help')?.textContent ?? '';
    expect(cliHelp, 'what the CLI switch does').toContain('cross-session messages');
    expect([cliHelp.includes('starts after the change'), cliHelp.includes('can still send to a session whose name they know')], 'when a change applies, and what a refusing session can still do').toEqual([true, true]);
    await type('coord-setting-waitSeconds', '60');
    await type('coord-setting-retentionDays', '14');
    await press(byId('coord-setting-messages'));
    await press(byId('coord-setting-cli'));
    await chooseOption(byId('coord-trusted-choose')!, 'Tester');
    await press(byId('coord-trusted-add'));
    expect(allById('coord-trusted-sender').map((one) => one.textContent), 'the trusted sender').toEqual(['Tester']);
    await press(byId('coord-settings-save'));
    expect(installed.coord.callsOf('coord_settings_set'), 'only what changed').toEqual([{ waitSeconds: 60, messages: { retentionDays: 14, enabled: false }, trustedSenders: ['leaf-2'], cliCrossSession: true }]);
    await vi.waitFor(() => expect(byId('coord-settings-dialog'), 'closed').toBeNull());
    await press(byId('resources-settings'));
    expect((byId('coord-setting-waitSeconds') as HTMLInputElement).value, 'the saved wait').toBe('60');
    expect(byId('coord-setting-cli')?.getAttribute('aria-checked'), 'the saved switch').toBe('true');
    await press(byId('coord-trusted-remove'));
    expect(allById('coord-trusted-sender'), 'removed from the list').toEqual([]);
    await press(byId('coord-settings-save'));
    expect(installed.coord.callsOf('coord_settings_set').at(-1), 'only the list').toEqual({ trustedSenders: [] });
  });

  it('shows what a swarm agent may do about the task sessions it started, and saves the choice', async () => {
    await mount();
    await press(byId('resources-settings'));
    const choice = byId('coord-setting-swarm-task-reach')!;
    expect(choice.getAttribute('data-value'), 'asks first by default').toBe('ask');
    expect(choice.textContent, 'the label of the default').toBe('Ask me first');
    const help = choice.closest('.ui-field')?.textContent ?? '';
    expect(help, 'the swarm agent and the task session it started').toContain('swarm agent that wants to message a task session it started');
    for (const meaning of ['Ask me first: ', 'Allow without asking: ', 'Never allow: ']) expect(help, `what ${meaning} means`).toContain(meaning);
    await chooseOption(choice, 'Never allow');
    expect(choice.getAttribute('data-value'), 'the trigger shows the choice').toBe('never');
    await press(byId('coord-settings-save'));
    expect(installed.coord.callsOf('coord_settings_set'), 'only the choice').toEqual([{ swarmMayMessageStartedTasks: 'never' }]);
    await vi.waitFor(() => expect(byId('coord-settings-dialog'), 'closed').toBeNull());
    await press(byId('resources-settings'));
    expect(byId('coord-setting-swarm-task-reach')?.getAttribute('data-value'), 'the saved choice').toBe('never');
    await chooseOption(byId('coord-setting-swarm-task-reach')!, 'Allow without asking');
    await press(byId('coord-settings-save'));
    expect(installed.coord.callsOf('coord_settings_set').at(-1), 'the second choice').toEqual({ swarmMayMessageStartedTasks: 'allow' });
  });

  it('closes without a call when nothing changed', async () => {
    await mount();
    await press(byId('resources-settings'));
    await press(byId('coord-settings-save'));
    await vi.waitFor(() => expect(byId('coord-settings-dialog'), 'closed').toBeNull());
    expect(installed.coord.callsOf('coord_settings_set'), 'nothing sent').toEqual([]);
  });

  it('shows the bounds at the fields and the handler’s refusal', async () => {
    await mount();
    await press(byId('resources-settings'));
    await type('coord-setting-claimSeconds', '5');
    await press(byId('coord-settings-save'));
    expect(fieldError('coord-setting-claimSeconds'), 'the bound').toBe('At least 10');
    expect(installed.coord.callsOf('coord_settings_set'), 'nothing sent').toEqual([]);
    await type('coord-setting-claimSeconds', '30');
    installed.coord.failNext('coord_settings_set', 'failed', 'the profile could not be written');
    await press(byId('coord-settings-save'));
    expect(byId('coord-settings-problem')?.textContent, 'the refusal in words').toBe('Agide could not do this. Try again; the app log has the details.');
  });

  it('names a stored leaf of the assistant, and says after a refused change that it must go', async () => {
    await mount({ ...world(), settings: { trustedSenders: ['present', 'former', 'gone'] } });
    installed.api.respond('assistant_state', { offered: true, state: { enabled: true, leafId: 'present', settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'ready', unreadable: false, unretired: ['former'] });
    await act(async () => refreshAssistant());
    await press(byId('resources-settings'));
    expect(allById('coord-trusted-sender').map((one) => one.textContent), 'the present and the former assistant, and a session without a leaf').toEqual(['Assistant', 'Assistant', 'A session that is gone']);
    await chooseOption(byId('coord-trusted-choose')!, 'Tester');
    await press(byId('coord-trusted-add'));
    installed.api.respond('coord_settings_set', { ok: false, error: { code: 'refused', message: 'refused', details: { reason: ASSISTANT_SENDER_REASON } } });
    await press(byId('coord-settings-save'));
    expect(byId('coord-settings-problem')?.textContent, 'the refusal says what to do').toBe('The assistant cannot be a trusted sender. Remove it from the trusted senders in the coordination settings.');
  });

  it('says so when the app cannot read the settings', async () => {
    await mount();
    installed.coord.failNext('coord_settings', 'failed', 'the store is busy');
    await press(byId('resources-settings'));
    expect(byId('coord-settings-dialog'), 'no Dialog').toBeNull();
    expect(byId('resources-problem')?.textContent, 'the reason').toBe('Agide could not do this. Try again; the app log has the details.');
    installed.api.respond('coord_settings', {});
    await act(async () => byId('resources-settings')?.click());
    await flush();
    expect(byId('resources-problem')?.textContent, 'an empty answer').toBe('Agide answered no settings.');
  });
});

describe('an answer that comes after its Dialog has closed', () => {
  const refusal = { ok: false, error: { code: 'refused', message: 'no' } };
  /** The next call of the command waits for the returned answer. */
  const hold = (command: string): ((value: unknown) => Promise<void>) => {
    let settle!: (value: unknown) => void;
    installed.api.respond(command, () => new Promise((resolve) => { settle = resolve; }));
    return async (value) => {
      await act(async () => settle(value));
      await flush();
    };
  };
  const typeNewResource = async (): Promise<void> => {
    await press(byId('resources-new'));
    await type('coord-field-title', 'My text');
  };
  const typed = (): string | undefined => (byId('coord-field-title') as HTMLInputElement | null)?.value;

  it('leaves the form open that the user types in when an earlier removal is done', async () => {
    await mount();
    const answer = hold('resource_delete');
    await press(inRow('e2e-desktop', 'resources-remove'));
    await press(byId('coord-remove-confirm'));
    await press(byId('coord-remove-cancel'));
    await typeNewResource();
    await answer({});
    expect(typed(), 'the form with its text').toBe('My text');
  });

  it('says nothing about an earlier removal in the Dialog of another resource, which can run its own', async () => {
    await mount();
    const answer = hold('resource_delete');
    await press(inRow('e2e-desktop', 'resources-remove'));
    await press(byId('coord-remove-confirm'));
    await press(byId('coord-remove-cancel'));
    await press(inRow('disk-home', 'resources-builtin'));
    expect(byId('coord-remove-confirm')?.getAttribute('aria-busy'), 'the new question waits for nothing').toBeNull();
    await answer(refusal);
    expect(byId('coord-remove-dialog')?.textContent, 'the new question').toContain('Switch off Free disk');
    expect(byId('coord-remove-problem'), 'no refusal of the other resource').toBeNull();
  });

  it('leaves the form open when an earlier switch-on is done', async () => {
    await mount();
    const answer = hold('resource_set_builtin');
    await press(inRow('docker-disk', 'resources-builtin'));
    await press(byId('coord-builtin-on-confirm'));
    await press(byId('coord-builtin-on-cancel'));
    await typeNewResource();
    await answer({});
    expect(typed(), 'the form with its text').toBe('My text');
  });

  it('leaves a second form open when the save of the first is done', async () => {
    await mount();
    const answer = hold('resource_update');
    await press(inRow('disk-home', 'resources-edit'));
    await type('coord-field-floor', '4096');
    await press(byId('coord-resource-save'));
    expect(byId('coord-field-floor')?.matches(':disabled'), 'no text that the save would lose').toBe(true);
    await press(byId('coord-resource-cancel'));
    await typeNewResource();
    await answer({});
    expect(typed(), 'the form with its text').toBe('My text');
  });

  it('leaves the form open when an earlier save of the coordination settings is done', async () => {
    await mount();
    await press(byId('resources-settings'));
    await type('coord-setting-waitSeconds', '60');
    const answer = hold('coord_settings_set');
    await press(byId('coord-settings-save'));
    await press(byId('coord-settings-cancel'));
    await typeNewResource();
    await answer({});
    expect(typed(), 'the form with its text').toBe('My text');
  });

  it('opens no settings over a Dialog that the user opened while they were read', async () => {
    await mount();
    const settings = await installed.coord.invoke('coord_settings', {});
    const answer = hold('coord_settings');
    await press(byId('resources-settings'));
    await typeNewResource();
    await answer(settings);
    expect(typed(), 'the form with its text').toBe('My text');
    expect(byId('coord-settings-dialog'), 'no settings').toBeNull();
  });
});
