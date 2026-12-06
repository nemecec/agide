// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush, render, type Rendered } from '../../testing/render';
import { definition, fakeLeaseId, heldLease } from '../coord/testing/fakeCoordBackend';
import { installCoord, type InstalledCoord } from '../coord/testing/installCoord';
import { LeaseChip } from './LeaseChip';

let rendered: Rendered | undefined;
let installed: InstalledCoord;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const desktop = definition({ id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive', rank: 0 });
const runs = definition({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 2, rank: 1 });
const chips = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-testid="lease-chip"]')];

describe('the lease chip', () => {
  it('shows the lock with the number of leases a session holds and the resources in its name', async () => {
    const shared = fakeLeaseId();
    installed = installCoord({
      definitions: [desktop, runs],
      leases: [heldLease({ leaseId: shared, parts: [{ resourceId: 'e2e-desktop', amount: 1 }, { resourceId: 'runs', amount: 1 }] }), heldLease({ parts: [{ resourceId: 'runs', amount: 1 }], holder: { kind: 'session', sessionId: 's2' } })],
    });
    rendered = await render(createElement('div', null, createElement(LeaseChip, { sessionId: 's1' }), createElement(LeaseChip, { sessionId: 's3' })));
    await flush();
    expect(chips().map((chip) => chip.textContent), 'one chip for the holder').toEqual(['Holds 1']);
    expect(chips()[0]?.getAttribute('aria-label'), 'the resources in words').toBe('Holds E2E desktop, Runs');
    expect(chips()[0]?.getAttribute('title'), 'the tooltip').toBe('Holds E2E desktop, Runs');
    expect(chips()[0]?.querySelector('svg')?.classList.contains('lucide-lock'), 'the lock glyph of COORD_ICONS.holds').toBe(true);
  });

  it('shows the clock while the session waits, and both words when it holds one lease and waits for another', async () => {
    installed = installCoord({
      definitions: [desktop, runs],
      leases: [
        heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }], holder: { kind: 'session', sessionId: 's9' } }),
        { leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId: 's1' }, parts: [{ resourceId: 'e2e-desktop', amount: 1 }], reason: 'next', state: 'queued', position: 1, requestedAt: '2026-12-06T09:00:00.000Z' },
      ],
    });
    rendered = await render(createElement(LeaseChip, { sessionId: 's1' }));
    await flush();
    expect(chips()[0]?.textContent, 'waits').toBe('Waits');
    expect(chips()[0]?.dataset.waits, 'marked as waiting').toBe('true');
    expect(chips()[0]?.querySelector('svg')?.classList.contains('lucide-clock'), 'the clock glyph of COORD_ICONS.waits').toBe(true);
    installed.coord.state.leases.push(heldLease({ parts: [{ resourceId: 'runs', amount: 1 }], holder: { kind: 'session', sessionId: 's1' } }));
    await act(async () => installed.api.emit({ type: 'coord.lease_changed', leaseId: 'x', resourceIds: ['runs'], state: 'held' }));
    await vi.waitFor(() => expect(chips()[0]?.textContent, 'holds and waits').toBe('Holds 1, waits'));
    expect(chips()[0]?.getAttribute('aria-label'), 'both in words').toBe('Holds Runs; Waits for E2E desktop');
    expect(chips()[0]?.querySelector('svg')?.classList.contains('lucide-lock'), 'the lock while it holds and waits').toBe(true);
  });

  it('shows nothing while the list cannot be read', async () => {
    installed = installCoord({ definitions: [desktop] });
    installed.coord.failNext('resource_list', 'not_built', 'not built yet');
    rendered = await render(createElement(LeaseChip, { sessionId: 's1' }));
    await flush();
    expect(rendered.container.textContent, 'nothing').toBe('');
  });
});
