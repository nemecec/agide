// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush, render, type Rendered } from '../../testing/render';
import { ResourcesSection } from '../settings/ResourcesSection';
import { LeaseChip } from '../tree/LeaseChip';
import { CoordinationPane } from './CoordinationPane';
import { definition, heldLease } from './testing/fakeCoordBackend';
import { installCoord, type InstalledCoord } from './testing/installCoord';

let rendered: Rendered | undefined;
let installed: InstalledCoord;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const desktop = definition({ id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive', rank: 0 });
const chips = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-testid="lease-chip"]')];

describe('the shared resource list of the pane, the chips and the settings section', () => {
  it('reads the list once for every view of the window and again after each lease, resource and figure event, but not after a message', async () => {
    installed = installCoord({ definitions: [desktop] });
    rendered = await render(createElement('div', null, createElement(LeaseChip, { sessionId: 's1' }), createElement(LeaseChip, { sessionId: 's2' }), createElement(ResourcesSection), createElement(CoordinationPane, { instanceId: 'p', config: {}, inputs: {} })));
    await flush();
    expect(installed.coord.callsOf('resource_list').length, 'one read for all of them').toBe(1);
    for (const event of [
      { type: 'coord.lease_changed', leaseId: 'l', resourceIds: ['e2e-desktop'], state: 'held' },
      { type: 'coord.resource_changed', resourceId: 'e2e-desktop' },
      { type: 'coord.figure_changed', resourceId: 'disk-home', value: 1, at: '2026-12-06T10:00:00.000Z' },
      { type: 'coord.message_sent', messageId: 'm', recipients: 1 },
    ] as const) {
      await act(async () => installed.api.emit(event));
    }
    await flush();
    expect(installed.coord.callsOf('resource_list').length, 'three events read again').toBe(4);
  });

  it('stops listening with the last view and reads afresh with the next one', async () => {
    installed = installCoord({ definitions: [desktop] });
    rendered = await render(createElement(LeaseChip, { sessionId: 's1' }));
    await flush();
    expect(installed.api.subscriberCount(), 'one subscription').toBe(1);
    await rendered.unmount();
    expect(installed.api.subscriberCount(), 'none after the last view').toBe(0);
    rendered = await render(createElement(LeaseChip, { sessionId: 's1' }));
    await flush();
    expect(installed.coord.callsOf('resource_list').length, 'read again').toBe(2);
  });

  it('ignores an answer that arrives after a newer read started', async () => {
    installed = installCoord({ definitions: [desktop], leases: [heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }], holder: { kind: 'session', sessionId: 's1' } })] });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const stale = { resources: [] };
    let first = true;
    installed.api.respond('resource_list', async (input: unknown) => {
      if (first) {
        first = false;
        await gate;
        return stale;
      }
      return installed.coord.invoke('resource_list', input);
    });
    rendered = await render(createElement(LeaseChip, { sessionId: 's1' }));
    await act(async () => installed.api.emit({ type: 'coord.resource_changed', resourceId: 'e2e-desktop' }));
    await vi.waitFor(() => expect(chips().length, 'the newer answer shows the lease').toBe(1));
    release();
    await flush();
    expect(chips().length, 'the older, empty answer is ignored').toBe(1);
  });
});

describe('the other parts of the pane', () => {
  it('ignores an older answer of the messages that arrives after a newer one', async () => {
    installed = installCoord({ definitions: [desktop] });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const record = (subject: string) => ({ messageId: `msg_${subject}`, seq: 1, fromSessionId: 's1', fromTitle: 'Builder', to: { session: 's2' }, subject, body: '', sentAt: '2026-12-06T09:00:00.000Z' });
    installed.api.respond('message_list', async () => {
      if (first) {
        first = false;
        await gate;
        return { messages: [record('older')], muted: [] };
      }
      return { messages: [record('newer')], muted: [] };
    });
    rendered = await render(createElement(CoordinationPane, { instanceId: 'p', config: {}, inputs: {} }));
    await act(async () => installed.api.emit({ type: 'coord.message_sent', messageId: 'm', recipients: 1 }));
    await act(async () => void document.querySelector('[data-testid="coord-tab-messages"]')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="coord-message-row"]')?.textContent, 'the newer answer').toContain('newer'));
    release();
    await flush();
    expect(document.querySelector('[data-testid="coord-message-row"]')?.textContent, 'the older answer is ignored').toContain('newer');
  });
});
