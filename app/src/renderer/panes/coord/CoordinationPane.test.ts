import { refreshAssistant } from '../assistant/assistantStore';
import { DEFAULT_ASSISTANT_SETTINGS } from '../../../core/assistant/types';
// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_SENDER_REASON } from '../../../core/coord/settings';
import type { Lease, MessageRecord } from '../../../core/coord/types';
import { click, setValue } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { CoordinationPane } from './CoordinationPane';
import { setCoordSettings } from './coordCommands';
import { definition, fakeLeaseId, heldLease, type FakeCoordInitial } from './testing/fakeCoordBackend';
import { installCoord, sessionLeaf, type InstalledCoord } from './testing/installCoord';

let rendered: Rendered | undefined;
let installed: InstalledCoord;
const NOW = new Date('2026-12-06T10:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});

const desktop = definition({ id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive', rank: 1, advice: 'Acquire before pnpm e2e' });
const disk = definition({ id: 'disk-home', title: 'Free disk', kind: 'counted', unit: 'MiB', maxAmount: 20_480, measure: { source: 'disk', folder: '/home/u', floorMiB: 3072 }, rank: 0, builtin: true });
const holder = heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }], holder: { kind: 'session', sessionId: 's1' }, reason: '<img src=x onerror=alert(1)> e2e run' });
const waiting = (sessionId: string, position: number, reason = 'next run'): Lease => ({
  leaseId: fakeLeaseId(),
  holder: { kind: 'session', sessionId },
  parts: [{ resourceId: 'e2e-desktop', amount: 1 }],
  reason,
  state: 'queued',
  position,
  requestedAt: '2026-12-06T09:50:00.000Z',
});

const busyWorld = (): FakeCoordInitial => ({
  now: () => NOW,
  definitions: [desktop, disk],
  figures: { 'disk-home': { value: 10_240, at: '2026-12-06T09:59:58.000Z' } },
  leases: [holder, waiting('s2', 1), waiting('s3', 2, 'a later run')],
  titles: { s1: 'Builder', s2: 'Tester', s3: 'Checker' },
});

async function mount(initial: FakeCoordInitial = busyWorld(), nodes = [sessionLeaf('leaf-1', 's1', 'Builder'), sessionLeaf('leaf-2', 's2', 'Tester'), sessionLeaf('leaf-3', 's3', 'Checker')], lockdir?: unknown): Promise<void> {
  installed = installCoord(initial, nodes);
  if (lockdir !== undefined) installed.api.respond('coord_lockdir_state', lockdir);
  rendered = await render(createElement(CoordinationPane, { instanceId: 'p1', config: {}, inputs: {} }));
  await vi.waitFor(() => expect(installed.coord.callsOf('resource_list').length, 'the first read').toBeGreaterThan(0));
  await flush();
}

const byId = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const allById = (id: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const textOf = (id: string): string => byId(id)?.textContent ?? '';
const press = async (element: HTMLElement | null | undefined): Promise<void> => {
  expect(element, 'the control is shown').toBeTruthy();
  await click(element!);
  await flush();
};
const openTab = async (id: string): Promise<void> => {
  await act(async () => void byId(id)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })));
  await flush();
};
const key = (name: string) => act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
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
const menuItems = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

describe('the Resources tab', () => {
  it('says there is nothing to share yet and offers to define a resource', async () => {
    await mount({ now: () => NOW });
    expect(textOf('coord-empty'), 'the empty state').toContain('No shared resources');
    await press(byId('coord-empty-new'));
    expect(byId('coord-resource-dialog'), 'the definition Dialog opens').not.toBeNull();
  });

  it('lists the resources in their order with the kind, the meter, the holders and the queue length', async () => {
    await mount();
    const rows = allById('coord-resource-row');
    expect(rows.map((row) => row.dataset.resource), 'by rank').toEqual(['disk-home', 'e2e-desktop']);
    expect(rows.map((row) => row.querySelector('[data-testid="coord-kind"]')?.textContent), 'the kind as a word').toEqual(['Counted', 'Exclusive']);
    expect(rows[0]?.querySelector('[data-testid="coord-meter"]')?.textContent, 'the meter in words with the age').toBe('7.0 GiB available of 10.0 GiB free, 0 MiB reserved, floor 3.0 GiB, measured just now');
    expect(rows[1]?.querySelector('[data-testid="coord-exclusive-state"]')?.textContent, 'an exclusive resource').toBe('Held');
    expect(rows[1]?.querySelector('[data-testid="coord-holders-cell"]')?.textContent, 'the holder').toBe('Builder');
    expect(rows.map((row) => row.querySelector('[data-testid="coord-waiting"]')?.textContent), 'the queue lengths').toEqual(['0', '2']);
  });

  it('draws no bar for the agents the app starts without a known limit, nor for a disk without a figure', async () => {
    const agents = definition({ id: 'app-agents', title: 'Agents the app starts', kind: 'counted', unit: 'count', measure: { source: 'app-started' }, rank: 2, builtin: true });
    await mount({ ...busyWorld(), definitions: [desktop, disk, agents], figures: { 'app-agents': { value: 1, at: '2026-12-06T09:59:58.000Z' } } });
    const meterOf = (id: string) => allById('coord-resource-row').find((row) => row.dataset.resource === id)!.querySelector('[data-testid="coord-meter"]')!;
    expect(meterOf('app-agents').querySelector('[data-testid="coord-meter-bar"]'), 'no bar for the count').toBeNull();
    expect(meterOf('app-agents').textContent, 'the count in words').toBe('1 running, measured just now');
    expect(meterOf('disk-home').querySelector('[data-testid="coord-meter-bar"]'), 'no bar without a figure').toBeNull();
    expect(meterOf('disk-home').textContent, 'why there is no figure').toBe('No figure: the last reading failed, or none was taken yet.');
  });

  it('shows the chosen resource in a Card with its holders, the reason as text, and its queue by position', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    expect(byId('coord-detail')?.dataset.resource, 'the Card of the desktop').toBe('e2e-desktop');
    expect(byId('coord-detail')?.textContent, 'the advice').toContain('Advice for agents: Acquire before pnpm e2e');
    expect(textOf('coord-holder-reason'), 'the reason is text, not markup').toBe('<img src=x onerror=alert(1)> e2e run');
    expect(byId('coord-detail')?.querySelector('img'), 'no element from the reason').toBeNull();
    expect(byId('coord-holder-row')?.textContent, 'since and the expiry').toContain('1 h ago');
    expect(byId('coord-holder-row')?.textContent, 'an expiry that passed').toContain('now');
    expect(allById('coord-queue-row').map((row) => row.querySelector('td')?.textContent), 'the positions').toEqual(['1', '2']);
    expect(allById('coord-queue-reason').map((cell) => cell.textContent), 'the waiters in order').toEqual(['next run', 'a later run']);
    expect(allById('coord-queue-row')[0]?.querySelector('[data-testid="coord-queue-front"]'), 'the head has no Move to front').toBeNull();
    expect(allById('coord-queue-front').length, 'the second can move').toBe(1);
  });

  it('numbers the queue of each resource from 1, so the head of a second queue cannot move', async () => {
    const device = definition({ id: 'device', title: 'Test device', kind: 'exclusive', rank: 2 });
    const onDevice = (sessionId: string, position: number): Lease => ({ ...waiting(sessionId, position), parts: [{ resourceId: 'device', amount: 1 }] });
    const deviceHolder = heldLease({ parts: [{ resourceId: 'device', amount: 1 }], holder: { kind: 'session', sessionId: 's4' } });
    await mount({ ...busyWorld(), definitions: [desktop, disk, device], leases: [holder, waiting('s2', 1), deviceHolder, onDevice('s3', 2), onDevice('s5', 3)], titles: { s1: 'Builder', s2: 'Tester', s3: 'Checker', s4: 'Linter', s5: 'Writer' } });
    await press(allById('coord-resource-open')[2]);
    expect(allById('coord-queue-row').map((row) => row.querySelector('td')?.textContent), 'the device queue from 1').toEqual(['1', '2']);
    expect(allById('coord-queue-row')[0]?.querySelector('[data-testid="coord-queue-front"]'), 'its head has no Move to front').toBeNull();
  });

  it('lists the holders of a counted resource oldest first, in the Card and in the row', async () => {
    const runs = definition({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 3, rank: 0 });
    const newer = heldLease({ parts: [{ resourceId: 'runs', amount: 1 }], holder: { kind: 'session', sessionId: 's2' }, grantedAt: '2026-12-06T09:50:00.000Z' });
    const older = heldLease({ parts: [{ resourceId: 'runs', amount: 1 }], holder: { kind: 'session', sessionId: 's1' }, grantedAt: '2026-12-06T09:10:00.000Z' });
    await mount({ now: () => NOW, definitions: [runs], leases: [newer, older], titles: { s1: 'Builder', s2: 'Tester' } });
    expect(allById('coord-holder-row').map((row) => row.dataset.lease), 'the older holder first').toEqual([older.leaseId, newer.leaseId]);
    expect(textOf('coord-holders-cell'), 'the row names them in the same order').toBe('Builder, Tester');
  });

  it('releases a holder’s lease with the user’s message after the Dialog, and the next request gets it', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-holder-release'));
    expect(byId('coord-release-dialog')?.textContent, 'the Dialog names the holder').toContain('Release the lease of Builder');
    expect(byId('coord-release-dialog')?.textContent, 'what happens with a queue').toContain('the first request in the queue is offered it');
    await setValue(byId('coord-release-message') as HTMLTextAreaElement, '  I need the desktop now  ');
    await press(byId('coord-release-confirm'));
    expect(installed.coord.callsOf('resource_lease_revoke'), 'the revoke with the message').toEqual([{ leaseId: holder.leaseId, expected: { state: 'held', resourceIds: ['e2e-desktop'] }, message: 'I need the desktop now' }]);
    await vi.waitFor(() => expect(byId('coord-release-dialog'), 'the Dialog closed').toBeNull());
    expect(installed.coord.state.leases.find((lease) => lease.leaseId === holder.leaseId), 'the lease ended with the message').toMatchObject({ state: 'ended', endReason: 'user', userMessage: 'I need the desktop now' });
    expect(textOf('coord-holder-row'), 'the head of the queue is offered').toContain('Tester');
  });

  it('keeps the lease when the Dialog is left with Keep it, and sends no message when none was typed', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-holder-release'));
    await press(byId('coord-release-cancel'));
    expect(installed.coord.callsOf('resource_lease_revoke'), 'nothing sent').toEqual([]);
    await press(byId('coord-holder-release'));
    await press(byId('coord-release-confirm'));
    expect(installed.coord.callsOf('resource_lease_revoke'), 'no message key').toEqual([{ leaseId: holder.leaseId, expected: { state: 'held', resourceIds: ['e2e-desktop'] } }]);
  });

  it('shows the handler’s refusal of a release in the Dialog, in words without the lease id, and keeps the Dialog open', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-holder-release'));
    installed.coord.failNext('resource_lease_revoke', 'refused', `lease ${holder.leaseId} is not yours`);
    await press(byId('coord-release-confirm'));
    expect(byId('coord-release-problem')?.getAttribute('role'), 'announced').toBe('alert');
    expect(textOf('coord-release-problem'), 'the refusal in words').toBe('The lease or resource may have changed since you opened it. Read its current state before deciding.');
    expect(byId('coord-release-dialog'), 'the Dialog stays').not.toBeNull();
    expect(byId('coord-problem'), 'nothing in the pane behind the Dialog').toBeNull();
  });

  it('names a lease that the handler no longer finds as ended, in the Dialog', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-holder-release'));
    installed.coord.failNext('resource_lease_revoke', 'not_found', `no lease ${holder.leaseId}`);
    await press(byId('coord-release-confirm'));
    expect(textOf('coord-release-problem'), 'the missing lease in words').toBe('That lease already ended.');
  });

  it('says a lease ended while its Dialog was open, and closes the Dialog on confirm without a call', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-holder-release'));
    installed.coord.state.leases = installed.coord.state.leases.map((lease) => (lease.leaseId === holder.leaseId ? { ...lease, state: 'ended', endReason: 'released' } : lease));
    await act(async () => installed.api.emit({ type: 'coord.lease_changed', leaseId: holder.leaseId, resourceIds: ['e2e-desktop'], state: 'ended', endReason: 'released' }));
    await vi.waitFor(() => expect(textOf('coord-release-problem'), 'the lease is gone').toBe('That lease already ended.'));
    await press(byId('coord-release-confirm'));
    expect(installed.coord.callsOf('resource_lease_revoke'), 'no call').toEqual([]);
    expect(byId('coord-release-dialog'), 'closed').toBeNull();
  });

  it('shows no alert while a release or a cancel that succeeds takes its row out of the list', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    const seen = watchFor('coord-release-problem');
    await press(byId('coord-holder-release'));
    await press(byId('coord-release-confirm'));
    await vi.waitFor(() => expect(byId('coord-release-dialog'), 'the release Dialog closed').toBeNull());
    await press(allById('coord-queue-cancel')[0]);
    await press(byId('coord-release-confirm'));
    await vi.waitFor(() => expect(byId('coord-release-dialog'), 'the cancel Dialog closed').toBeNull());
    expect(installed.coord.callsOf('resource_lease_revoke').length, 'both calls').toBe(2);
    expect(seen(), 'no alert at any moment').toBe(false);
  });

  it('says that a lease ended when the handler refused the release because it had ended', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-holder-release'));
    installed.coord.state.leases = installed.coord.state.leases.map((lease) => (lease.leaseId === holder.leaseId ? { ...lease, state: 'ended', endReason: 'released' } : lease));
    await press(byId('coord-release-confirm'));
    expect(installed.coord.callsOf('resource_lease_revoke'), 'the call went out').toEqual([{ leaseId: holder.leaseId, expected: { state: 'held', resourceIds: ['e2e-desktop'] } }]);
    await vi.waitFor(() => expect(textOf('coord-release-problem'), 'that it ended, not the refusal').toBe('That lease already ended.'));
  });

  it('says a queued request ended while its cancel Dialog was open', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    const head = allById('coord-queue-row')[0]!.dataset.lease!;
    await press(allById('coord-queue-cancel')[0]);
    installed.coord.state.leases = installed.coord.state.leases.map((lease) => (lease.leaseId === head ? { ...lease, state: 'ended', endReason: 'released' } : lease));
    await act(async () => installed.api.emit({ type: 'coord.lease_changed', leaseId: head, resourceIds: ['e2e-desktop'], state: 'ended', endReason: 'released' }));
    await vi.waitFor(() => expect(textOf('coord-release-problem'), 'the request is gone').toBe('That lease already ended.'));
    expect(textOf('coord-release-confirm'), 'the button only closes').toBe('Close');
  });

  it('puts the first focus of the release Dialog on the message, and focus on the heading of the list after the row is gone', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    byId('coord-holder-release')!.focus();
    await press(byId('coord-holder-release'));
    await vi.waitFor(() => expect(document.activeElement, 'the message field').toBe(byId('coord-release-message')));
    await press(byId('coord-release-confirm'));
    await vi.waitFor(() => expect(document.activeElement, 'the Holders heading after a release').toBe(byId('coord-holders-heading')));
    allById('coord-queue-cancel')[0]!.focus();
    await press(allById('coord-queue-cancel')[0]);
    await press(byId('coord-release-confirm'));
    await vi.waitFor(() => expect(document.activeElement, 'the Queue heading after a cancel').toBe(byId('coord-queue-heading')));
  });

  it('puts focus on the Holders heading when the Dialog of a lease that ended under it closes', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    byId('coord-holder-release')!.focus();
    await press(byId('coord-holder-release'));
    installed.coord.state.leases = installed.coord.state.leases.map((lease) => (lease.leaseId === holder.leaseId ? { ...lease, state: 'ended', endReason: 'released' } : lease));
    await act(async () => installed.api.emit({ type: 'coord.lease_changed', leaseId: holder.leaseId, resourceIds: ['e2e-desktop'], state: 'ended', endReason: 'released' }));
    await vi.waitFor(() => expect(textOf('coord-release-confirm'), 'the button only closes').toBe('Close'));
    await press(byId('coord-release-confirm'));
    await vi.waitFor(() => expect(document.activeElement, 'the Holders heading').toBe(byId('coord-holders-heading')));
  });

  it('says what a release of a counted lease and of a lease nobody waits behind does', async () => {
    const runs = definition({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 2, rank: 0 });
    await mount({ now: () => NOW, definitions: [runs, desktop], leases: [heldLease({ parts: [{ resourceId: 'runs', amount: 1 }] }), holder], titles: { s1: 'Builder' } });
    await press(byId('coord-holder-release'));
    expect(byId('coord-release-dialog')?.textContent, 'counted').toContain('its amount becomes available again');
    await press(byId('coord-release-cancel'));
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-holder-release'));
    expect(byId('coord-release-dialog')?.textContent, 'nobody waits').toContain('nobody holds it then');
  });

  it('releases the user’s own hold from its holder row without the Dialog', async () => {
    const mine: Lease = { ...heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] }), holder: { kind: 'user' } };
    await mount({ now: () => NOW, definitions: [desktop], leases: [mine], titles: {} });
    await press(byId('coord-holder-release-own'));
    expect(byId('coord-release-dialog'), 'no Dialog for the user’s own lease').toBeNull();
    expect(installed.coord.callsOf('resource_release'), 'released').toEqual([{ leaseId: mine.leaseId }]);
    expect(installed.coord.callsOf('resource_lease_revoke'), 'not revoked').toEqual([]);
  });

  it('moves the chosen one of three waiting requests to the front and cancels another one after the Dialog', async () => {
    await mount({ ...busyWorld(), leases: [holder, waiting('s2', 1), waiting('s3', 2, 'a later run'), waiting('s4', 3, 'the last run')], titles: { s1: 'Builder', s2: 'Tester', s3: 'Checker', s4: 'Linter' } });
    await press(allById('coord-resource-open')[1]);
    const last = installed.coord.state.leases.find((lease) => lease.reason === 'the last run')!;
    await press(allById('coord-queue-row')[2]?.querySelector<HTMLElement>('[data-testid="coord-queue-front"]'));
    expect(installed.coord.callsOf('resource_queue_move'), 'the move names the chosen request').toEqual([{ leaseId: last.leaseId }]);
    expect(allById('coord-queue-reason').map((cell) => cell.textContent), 'the moved request is first').toEqual(['the last run', 'next run', 'a later run']);
    await press(allById('coord-queue-cancel')[2]);
    expect(byId('coord-release-dialog')?.textContent, 'cancel names the waiter').toContain('Cancel the request of Checker');
    await press(byId('coord-release-confirm'));
    expect(installed.coord.callsOf('resource_lease_revoke').length, 'the cancel').toBe(1);
    await vi.waitFor(() => expect(allById('coord-queue-row').length, 'two requests left').toBe(2));
  });

  it('pauses a resource with the switch of its Card and lifts the pause again', async () => {
    await mount();
    await press(allById('coord-resource-open')[1]);
    await press(byId('coord-paused'));
    expect(installed.coord.callsOf('resource_set_paused'), 'paused').toEqual([{ resourceId: 'e2e-desktop', paused: true }]);
    await vi.waitFor(() => expect(allById('coord-resource-row')[1]?.textContent, 'the row says so').toContain('e2e-desktop, paused'));
    expect((byId('coord-hold') as HTMLButtonElement).disabled, 'no hold on a paused resource').toBe(true);
    await press(byId('coord-paused'));
    expect(installed.coord.callsOf('resource_set_paused').at(-1), 'the pause lifted').toEqual({ resourceId: 'e2e-desktop', paused: false });
    await vi.waitFor(() => expect(allById('coord-resource-row')[1]?.textContent, 'no longer paused').not.toContain('paused'));
  });

  it('holds a free exclusive resource for the user, says so, and releases it', async () => {
    await mount({ now: () => NOW, definitions: [desktop], titles: {} });
    await press(byId('coord-hold'));
    expect(installed.coord.callsOf('resource_acquire'), 'the user acquires without waiting in the call').toEqual([{ parts: [{ resourceId: 'e2e-desktop', amount: 1 }], reason: 'Held by the user from the Resources pane', waitSeconds: 0 }]);
    expect(textOf('coord-info'), 'granted').toBe('You hold E2E desktop until you release it.');
    await vi.waitFor(() => expect(textOf('coord-holder-row'), 'the user is the holder').toContain('You'));
    expect(textOf('coord-holder-row'), 'no expiry').toContain('When released');
    await press(byId('coord-hold-release'));
    expect(installed.coord.callsOf('resource_release').length, 'released').toBe(1);
    await vi.waitFor(() => expect(byId('coord-no-holders'), 'free again').not.toBeNull());
  });

  it('queues the user behind a holder and offers to stop waiting', async () => {
    await mount({ now: () => NOW, definitions: [desktop], leases: [holder], titles: { s1: 'Builder' } });
    await press(byId('coord-hold'));
    expect(textOf('coord-info'), 'queued with the position').toBe('You wait for E2E desktop at position 1. It is yours when the holder releases it.');
    await vi.waitFor(() => expect(textOf('coord-hold-release'), 'the button to stop waiting').toBe('Stop waiting'));
    await press(byId('coord-queue-cancel-own'));
    expect(installed.coord.callsOf('resource_release').length, 'the user withdraws').toBe(1);
  });

  it('holds from the toolbar menu, which lists the exclusive resources the user may ask for', async () => {
    const other = definition({ id: 'device', title: 'Test device', kind: 'exclusive', rank: 2 });
    await mount({ now: () => NOW, definitions: [desktop, other, disk], titles: {} });
    byId('coord-hold-menu')?.focus();
    await key('ArrowDown');
    expect(menuItems().map((item) => item.textContent), 'exclusive resources only').toEqual(['E2E desktop', 'Test device']);
    await press(menuItems()[1]);
    expect(installed.coord.callsOf('resource_acquire'), 'the device').toMatchObject([{ parts: [{ resourceId: 'device', amount: 1 }] }]);
    expect(byId('coord-detail')?.dataset.resource, 'the Card of the held resource').toBe('device');
  });

  it('shows a refused hold as a problem in the user’s words', async () => {
    await mount({ now: () => NOW, definitions: [desktop], titles: {} });
    installed.api.respond('resource_acquire', { status: 'refused', reason: 'limit', message: 'You hold 4 leases, the most a session may hold.' });
    await press(byId('coord-hold'));
    expect(textOf('coord-problem'), 'the limit').toBe('You hold as many leases as Agide allows. Release one first.');
    installed.api.respond('resource_acquire', { status: 'refused', reason: 'held', message: 'You hold a. Release them and acquire them together with b in one call.' });
    await press(byId('coord-hold'));
    expect(textOf('coord-problem'), 'held elsewhere').toBe('You hold another resource, and E2E desktop is not free. Release your hold first, or ask again when E2E desktop is free.');
  });

  it('says that the user already waits when a hold is refused for that', async () => {
    const device = definition({ id: 'device', title: 'Test device', kind: 'exclusive', rank: 2 });
    const mine: Lease = { ...waiting('s9', 1), holder: { kind: 'user' } };
    await mount({ now: () => NOW, definitions: [desktop, device], leases: [holder, mine], titles: { s1: 'Builder' } });
    await press(allById('coord-resource-open')[1]);
    installed.api.respond('resource_acquire', { status: 'refused', reason: 'limit', message: 'You already wait for a lease.' });
    await press(byId('coord-hold'));
    expect(textOf('coord-problem'), 'the wait').toBe('You already wait for a resource. Stop waiting first.');
  });

  it('offers in the menu only what the service would give: nothing while the user waits, only free resources while the user holds one', async () => {
    const device = definition({ id: 'device', title: 'Test device', kind: 'exclusive', rank: 2 });
    const phone = definition({ id: 'phone', title: 'Phone', kind: 'exclusive', rank: 3 });
    const mine: Lease = { ...heldLease({ parts: [{ resourceId: 'phone', amount: 1 }] }), holder: { kind: 'user' } };
    await mount({ now: () => NOW, definitions: [desktop, device, phone], leases: [holder, mine], titles: { s1: 'Builder' } });
    byId('coord-hold-menu')?.focus();
    await key('ArrowDown');
    expect(menuItems().map((item) => item.textContent), 'the free device only: the desktop is held and the phone is the user’s').toEqual(['Test device']);
    await key('Escape');
    installed.coord.state.leases = [holder, { ...mine, state: 'queued', position: 1, parts: [{ resourceId: 'e2e-desktop', amount: 1 }] }];
    await act(async () => installed.api.emit({ type: 'coord.resource_changed', resourceId: 'e2e-desktop' }));
    await vi.waitFor(() => expect((byId('coord-hold-menu') as HTMLButtonElement).disabled, 'nothing to offer while the user waits').toBe(true));
  });

  it('shows the empty state only for a list that was read', async () => {
    installed = installCoord({ now: () => NOW });
    installed.coord.failNext('resource_list', 'failed', 'disk I/O');
    rendered = await render(createElement(CoordinationPane, { instanceId: 'p1', config: {}, inputs: {} }));
    await vi.waitFor(() => expect(textOf('coord-problem'), 'the failure').toBe('Agide could not do this. Try again; the app log has the details.'));
    expect(byId('coord-empty'), 'no empty state after a failed read').toBeNull();
  });

  it('reads the list again after a lease event, and shows a list that cannot be read', async () => {
    await mount({ now: () => NOW, definitions: [desktop], titles: {} });
    installed.coord.state.leases.push(heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }], holder: { kind: 'app', label: 'review-check', runId: 'r1' } }));
    await act(async () => installed.api.emit({ type: 'coord.lease_changed', leaseId: 'x', resourceIds: ['e2e-desktop'], state: 'held' }));
    await vi.waitFor(() => expect(textOf('coord-holder-row'), 'the app run holds it').toContain('Review check'));
    installed.coord.failNext('resource_list', 'failed', 'the store is busy');
    await act(async () => installed.api.emit({ type: 'coord.resource_changed', resourceId: 'e2e-desktop' }));
    await vi.waitFor(() => expect(textOf('coord-problem'), 'the failed read in words').toBe('Agide could not do this. Try again; the app log has the details.'));
    expect(byId('coord-holder-row'), 'the last list stays').not.toBeNull();
  });

  it('shows the queue length alone when the handler gives no queue', async () => {
    await mount({ now: () => NOW, definitions: [desktop], leases: [holder, waiting('s2', 1)], titles: {} });
    installed.api.respond('resource_list', () => {
      const answer = installed.coord.invoke('resource_list', {}) as { ok: true; value: { resources: Record<string, unknown>[] } };
      return answer.value.resources.map(({ queue: _queue, ...rest }) => rest);
    });
    await act(async () => installed.api.emit({ type: 'coord.figure_changed', resourceId: 'e2e-desktop', value: 1, at: NOW.toISOString() }));
    await vi.waitFor(() => expect(textOf('coord-queue-count'), 'the count').toBe('One request waits.'));
  });
});

const message = (over: Partial<MessageRecord> = {}): MessageRecord => ({
  messageId: 'msg_00000001-0000-4000-8000-000000000000',
  seq: 1,
  fromSessionId: 's1',
  fromTitle: 'Builder',
  to: { session: 's2' },
  subject: 'Build is green',
  body: 'Done.',
  sentAt: '2026-12-06T09:40:00.000Z',
  ...over,
});

describe('the Messages tab', () => {
  it('shows subjects and bodies as plain text, with markup, terminal codes and direction overrides visible', async () => {
    const body = '<script>alert(1)</script>\n\u001b[31mred\u001b[0m and ‮evil';
    await mount({ ...busyWorld(), messages: [message({ body, subject: '<b>bold</b>' }), message({ messageId: 'msg_2', seq: 2, subject: 'Second', to: { swarm: 'sw1', role: 'worker' } })] });
    await openTab('coord-tab-messages');
    const rows = allById('coord-message-row');
    expect(rows.map((row) => row.dataset.message), 'newest first').toEqual(['msg_2', 'msg_00000001-0000-4000-8000-000000000000']);
    expect(rows[1]?.textContent, 'the subject as text').toContain('<b>bold</b>');
    expect(rows[1]?.textContent, 'the recipient from the tree').toContain('Tester');
    expect(rows[0]?.textContent, 'a swarm address').toContain('Swarm sw1, the workers');
    const disclosure = rows[1]?.querySelector('[data-testid="coord-message-disclosure"] button') as HTMLElement;
    await press(disclosure);
    expect(rows[1]?.querySelector('[data-testid="coord-message-body"]')?.textContent, 'the body escaped').toBe('<script>alert(1)</script>\n\\u{001B}[31mred\\u{001B}[0m and \\u{202E}evil');
    expect(document.querySelector('script'), 'no element from the body').toBeNull();
  });

  it.each(['current', 'unretired'])('only takes a stored trust in a known %s assistant leaf back, and offers none', async (kind) => {
    await mount({ ...busyWorld(), messages: [message()], settings: { trustedSenders: ['leaf-1', 'leaf-2'] } });
    installed.api.respond('assistant_state', { offered: true, state: { enabled: true, settings: DEFAULT_ASSISTANT_SETTINGS, ...(kind === 'current' ? { leafId: 'leaf-1', sessionId: 's1' } : {}) }, status: 'ready', unreadable: false, unretired: kind === 'unretired' ? ['leaf-1'] : [] });
    await openTab('coord-tab-messages');
    await act(async () => refreshAssistant());
    expect(byId('coord-message-trusted'), 'a stored trust gives the assistant no trusted chip').toBeNull();
    byId('coord-message-menu')?.focus(); await key('ArrowDown');
    expect(menuItems().map(item => item.textContent), 'the stored trust can be taken back').toEqual(['Mute this sender', 'Stop trusting this sender']);
    await press(menuItems().find((item) => item.textContent === 'Stop trusting this sender'));
    expect(installed.coord.callsOf('coord_settings_set'), 'the list goes without the leaf of the assistant').toEqual([{ trustedSenders: ['leaf-2'] }]);
    byId('coord-message-menu')?.focus(); await key('ArrowDown');
    await vi.waitFor(() => expect(menuItems().map(item => item.textContent), 'without a stored trust the menu only offers the mute').toEqual(['Mute this sender']));
  });

  it.each([['no message', []], ['messages of other senders', [message()]]])('takes the mute of the assistant back over a list with %s', async (_list, messages) => {
    await mount({ ...busyWorld(), messages, assistants: ['former', 'present'], muted: ['s2', 'former'] });
    installed.api.respond('assistant_state', { offered: true, state: { enabled: false, settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'off', unreadable: false, unretired: [] });
    await openTab('coord-tab-messages');
    await act(async () => refreshAssistant());
    expect(textOf('coord-assistant-muted'), 'the notice while the assistant is removed').toContain('The assistant is muted. Its messages reach no session.');
    expect(textOf('coord-assistant-allow'), 'the words of the button').toBe('Allow messages');
    await press(byId('coord-assistant-allow'));
    expect(installed.coord.callsOf('message_mute_sender'), 'the mute of the assistant ends').toEqual([{ sessionId: 'former', muted: false }]);
    await vi.waitFor(() => expect(byId('coord-assistant-muted'), 'the notice goes').toBeNull());
    expect([...installed.coord.state.muted], 'the other sender stays muted').toEqual(['s2']);
  });

  it('shows no notice of the assistant while only other senders are muted', async () => {
    await mount({ ...busyWorld(), messages: [message()], muted: ['s1'] });
    await openTab('coord-tab-messages');
    expect(byId('coord-message-muted'), 'the muted sender').not.toBeNull();
    expect(byId('coord-assistant-muted'), 'no notice without a muted assistant').toBeNull();
  });

  it('takes the mute of a sender without a message on the list back, and shows a listed sender and the assistant no second time', async () => {
    const leaves = [sessionLeaf('leaf-1', 's1', 'Builder'), sessionLeaf('leaf-2', 's2', 'Tester'), sessionLeaf('leaf-3', 's3', 'Present'), sessionLeaf('leaf-4', 's4', 'Former')];
    await mount({ ...busyWorld(), messages: [message()], assistants: ['s3', 's4'], muted: ['s1', 's2', 's3', 'no-leaf'] }, leaves);
    const notices = (): (string | null)[] => allById('coord-sender-muted').map((notice) => notice.textContent);
    await openTab('coord-tab-messages');
    expect(notices(), 'the muted assistant has its own notice, also before its state is read').not.toContain('Present is muted. No message of it is listed. Allow messages');
    installed.api.respond('assistant_state', { offered: true, state: { enabled: true, leafId: 'leaf-3', sessionId: 's3', settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'ready', unreadable: false, unretired: ['leaf-4'] });
    await act(async () => refreshAssistant());
    expect(notices(), 'the muted sender that no row names').toEqual(['Tester is muted. No message of it is listed. Allow messages']);
    await press(byId('coord-sender-allow'));
    expect(installed.coord.callsOf('message_mute_sender'), 'the mute of that sender ends').toEqual([{ sessionId: 's2', muted: false }]);
    await vi.waitFor(() => expect(byId('coord-sender-muted'), 'the notice goes').toBeNull());
  });

  it('mutes a sender and marks one as trusted through its menu', async () => {
    await mount({ ...busyWorld(), messages: [message()] });
    await openTab('coord-tab-messages');
    byId('coord-message-menu')?.focus();
    await key('ArrowDown');
    expect(menuItems().map((item) => item.textContent), 'the sender menu').toEqual(['Mute this sender', 'Trust this sender']);
    await press(menuItems()[0]);
    expect(installed.coord.callsOf('message_mute_sender'), 'muted').toEqual([{ sessionId: 's1', muted: true }]);
    await vi.waitFor(() => expect(byId('coord-message-muted'), 'the row says muted').not.toBeNull());
    byId('coord-message-menu')?.focus();
    await key('ArrowDown');
    await press(menuItems().find((item) => item.textContent === 'Trust this sender'));
    expect(installed.coord.callsOf('coord_settings_set'), 'the leaf of the sender is trusted').toEqual([{ trustedSenders: ['leaf-1'] }]);
    await vi.waitFor(() => expect(byId('coord-message-trusted'), 'the row says trusted').not.toBeNull());
    byId('coord-message-menu')?.focus();
    await key('ArrowDown');
    expect(menuItems().map((item) => item.textContent), 'the opposite entries').toEqual(['Allow messages from this sender', 'Stop trusting this sender']);
    await press(menuItems().find((item) => item.textContent === 'Stop trusting this sender'));
    expect(installed.coord.callsOf('coord_settings_set').at(-1), 'the leaf leaves the trusted list').toEqual({ trustedSenders: [] });
    await vi.waitFor(() => expect(byId('coord-message-trusted'), 'the row no longer says trusted').toBeNull());
    byId('coord-message-menu')?.focus();
    await key('ArrowDown');
    await press(menuItems().find((item) => item.textContent === 'Allow messages from this sender'));
    expect(installed.coord.callsOf('message_mute_sender').at(-1), 'unmuted').toEqual({ sessionId: 's1', muted: false });
  });

  it('keeps a sender trusted meanwhile in the settings when it trusts another one from the menu', async () => {
    await mount({ ...busyWorld(), messages: [message()] });
    await openTab('coord-tab-messages');
    installed.coord.state.settings = { ...installed.coord.state.settings, trustedSenders: ['leaf-2'] };
    byId('coord-message-menu')?.focus();
    await key('ArrowDown');
    await press(menuItems().find((item) => item.textContent === 'Trust this sender'));
    await vi.waitFor(() => expect(installed.coord.callsOf('coord_settings_set'), 'both leaves').toEqual([{ trustedSenders: ['leaf-2', 'leaf-1'] }]));
  });

  it('says that a stored leaf of the assistant stops the trust in another sender', async () => {
    await mount({ ...busyWorld(), messages: [message()], settings: { trustedSenders: ['leaf-3'] } });
    await openTab('coord-tab-messages');
    installed.api.respond('coord_settings_set', { ok: false, error: { code: 'refused', message: 'refused', details: { reason: ASSISTANT_SENDER_REASON } } });
    byId('coord-message-menu')?.focus();
    await key('ArrowDown');
    await press(menuItems().find((item) => item.textContent === 'Trust this sender'));
    await vi.waitFor(() => expect(textOf('coord-problem'), 'the refusal says what to do').toBe('The assistant cannot be a trusted sender. Remove it from the trusted senders in the coordination settings.'));
  });

  it('reads the settings again when another view of the window saves them', async () => {
    await mount({ ...busyWorld(), messages: [message()] });
    await openTab('coord-tab-messages');
    expect(byId('coord-messages-off'), 'messages on').toBeNull();
    await act(async () => void (await setCoordSettings({ messages: { enabled: false } })));
    await vi.waitFor(() => expect(byId('coord-messages-off'), 'the pane shows the saved setting').not.toBeNull());
  });

  it('cannot trust a sender whose leaf is gone, and says when messages are off', async () => {
    await mount({ ...busyWorld(), messages: [message({ fromSessionId: 's9', fromTitle: 'Gone' })], settings: { messages: { enabled: false } } });
    await openTab('coord-tab-messages');
    expect(byId('coord-messages-off'), 'off in the settings').not.toBeNull();
    byId('coord-message-menu')?.focus();
    await key('ArrowDown');
    expect(menuItems()[1]?.getAttribute('aria-disabled') ?? menuItems()[1]?.dataset.disabled, 'trust is not offered').not.toBeUndefined();
  });

  it('says there are no messages', async () => {
    await mount({ ...busyWorld(), messages: [] });
    await openTab('coord-tab-messages');
    expect(byId('coord-messages-empty'), 'the empty state').not.toBeNull();
  });
});

describe('the History tab', () => {
  it('lists the ended leases, the latest first, with why each ended and the user’s message', async () => {
    const ended = (reason: NonNullable<Lease['endReason']>, endedAt: string, extra: Partial<Lease> = {}): Lease => ({ ...heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] }), state: 'ended', endReason: reason, endedAt, ...extra });
    await mount({ ...busyWorld(), leases: [ended('released', '2026-12-06T09:10:00.000Z'), ended('user', '2026-12-06T09:20:00.000Z', { userMessage: 'Sorry, I need it', holder: { kind: 'session', sessionId: 's9' } })] });
    await openTab('coord-tab-history');
    const rows = allById('coord-history-row');
    expect(rows.map((row) => row.querySelector('[data-testid="coord-history-reason"]')?.textContent), 'the reasons in words').toEqual(['Ended by youYour message: Sorry, I need it', 'Released']);
    expect(rows[0]?.textContent, 'a session the tree no longer has').toContain('A session that is gone');
    expect(rows[1]?.textContent, 'the resource title').toContain('E2E desktop');
    expect(installed.coord.callsOf('coord_lease_log')[0], 'seven days back').toMatchObject({ limit: 200 });
  });

  it('says when nothing ended and reads again when a lease ends', async () => {
    await mount();
    await openTab('coord-tab-history');
    expect(byId('coord-history-empty'), 'nothing ended').not.toBeNull();
    installed.coord.state.leases = installed.coord.state.leases.map((lease) => (lease.leaseId === holder.leaseId ? { ...lease, state: 'ended', endReason: 'max_hold', endedAt: NOW.toISOString() } : lease));
    await act(async () => installed.api.emit({ type: 'coord.lease_changed', leaseId: holder.leaseId, resourceIds: ['e2e-desktop'], state: 'ended', endReason: 'max_hold' }));
    await vi.waitFor(() => expect(textOf('coord-history-reason'), 'the ended lease').toBe('Hold ended'));
  });
});

describe('the state of the machine-wide locks in the header', () => {
  const nodes = [sessionLeaf('leaf-1', 's1', 'Builder')];
  const SINCE = '2026-12-12T10:00:00.000Z';
  const mark = (): HTMLElement | null => byId('coord-lockdir');

  it('says in words that the locks are on', async () => {
    await mount(busyWorld(), nodes, { available: true, localLeases: false });
    expect(textOf('coord-lockdir'), 'the words of the header').toBe('Machine-wide locks on');
    expect(byId('coord-lockdir')?.dataset.tone, 'no warning').toBe('neutral');
  });

  it('names an open that failed, an overlap and a fault in words', async () => {
    const words: [string, string][] = [
      ['open_failed', 'Machine-wide locks off, retrying'],
      ['overlap', 'Machine-wide locks off'],
      ['degraded', 'Machine-wide locks have a fault'],
    ];
    for (const [reason, label] of words) {
      await mount(busyWorld(), nodes, { available: false, since: SINCE, reason, localLeases: false });
      expect(textOf('coord-lockdir'), `the header for ${reason}`).toBe(label);
      expect(mark()?.dataset.tone, `a warning for ${reason}`).toBe('warning');
      await rendered?.unmount();
      rendered = undefined;
    }
  });

  it('says that leases from before the switch stay local while the locks are on', async () => {
    await mount(busyWorld(), nodes, { available: true, localLeases: true });
    expect(textOf('coord-lockdir'), 'the words of the header').toBe('Machine-wide locks on, some leases stay local');
  });

  it('shows no state until one is read, and none for an answer that is not a state', async () => {
    await mount(busyWorld(), nodes, { available: 'yes' });
    expect(mark(), 'no mark').toBeNull();
    expect(byId('coord-pane'), 'the pane itself is shown').not.toBeNull();
  });

  it('follows the state: off, then on again', async () => {
    await mount(busyWorld(), nodes, { available: true, localLeases: false });
    await act(async () => installed.api.emit({ type: 'coord.lockdir_changed', available: false, since: SINCE, reason: 'open_failed', localLeases: false }));
    expect(textOf('coord-lockdir'), 'the open failed').toBe('Machine-wide locks off, retrying');
    await act(async () => installed.api.emit({ type: 'coord.lockdir_changed', available: true, localLeases: false }));
    expect(textOf('coord-lockdir'), 'the locks came on').toBe('Machine-wide locks on');
  });

  it('holds no path and no e-mail address', async () => {
    await mount(busyWorld(), nodes, { available: false, since: SINCE, reason: 'overlap', localLeases: true });
    expect(textOf('coord-lockdir'), 'the words of the header').not.toMatch(/[/\\@]/);
  });
});

it('names every resource ended by the displayed lease', async () => {
  await mount({ definitions: [desktop, { ...desktop, id: 'phone', title: 'Test phone' }], leases: [{ ...holder, parts: [{ resourceId: desktop.id, amount: 1 }, { resourceId: 'phone', amount: 1 }] }] });
  await press(byId('coord-holder-release'));
  expect(byId('coord-release-dialog')?.textContent, 'the confirmation names the other resource').toContain('Test phone');
});
