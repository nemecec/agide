// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccessGrant } from '../../../core/access/types';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { Toolbar } from '../../ui/Toolbar';
import { AccessGrantsChip } from './AccessGrantsChip';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

const grant = (action: AccessGrant['action'], targetId: string, effect: 'allow' | 'deny' = 'allow'): AccessGrant => ({
  sessionId: 's1',
  action,
  target: { kind: action.startsWith('note') ? 'note' : 'mount', id: targetId, nodeId: `leaf-${targetId}` },
  effect,
  requestId: `r-${targetId}`,
  createdAt: '2026-12-01T10:00:00.000Z',
});

async function mount(grants: readonly AccessGrant[]): Promise<void> {
  fake = installFakeApi({
    access_grants_list: grants,
    access_grant_revoke: { revoked: true },
    ui_list_tree: { nodes: [{ id: 'leaf-n1', kind: 'leaf', title: 'Plan ‮exe', parentId: 'f1' }] },
  });
  // The chip sits in the session bar, a toolbar.
  rendered = await render(createElement(Toolbar, { 'aria-label': 'Session' }, createElement(AccessGrantsChip, { sessionId: 's1' })));
}

describe('AccessGrantsChip', () => {
  it('renders nothing while the session holds no grant', async () => {
    await mount([]);
    expect(byId('access-grants-chip'), 'no chip').toBeNull();
    expect(fake.invoke.mock.calls[0], 'the grants of this session are read').toEqual(['access_grants_list', { sessionId: 's1' }]);
  });

  it('renders nothing when the grants answer holds no list', async () => {
    fake = installFakeApi({});
    rendered = await render(createElement(Toolbar, { 'aria-label': 'Session' }, createElement(AccessGrantsChip, { sessionId: 's1' })));
    expect(fake.invoke.mock.calls[0]?.[0], 'the grants were asked for').toBe('access_grants_list');
    expect(byId('access-grants-chip'), 'an answer without a list shows no chip and does not break the session bar').toBeNull();
  });

  it('counts the grants, lists them with the target title as plain text and revokes one', async () => {
    await mount([grant('note.read', 'n1'), grant('mount.read', 'm1', 'deny')]);
    expect(byId('access-grants-chip')?.textContent, 'the chip counts the grants').toBe('Access: 2');
    await click(byId('access-grants-chip')!);
    const rows = all('access-grant');
    expect(rows.map((row) => row.dataset['effect']), 'an allow and a quiet deny').toEqual(['allow', 'deny']);
    expect(rows[0]?.textContent, 'the action and the escaped leaf title').toContain('Read the notePlan \\u{202E}exe');
    expect(rows[1]?.textContent, 'a quiet deny says so; a target without a leaf shows its id').toContain('List and read files: denied, no cardmount m1');
    await click(rows[0]!.querySelector('[data-testid="access-grant-revoke"]')!);
    expect(fake.invoke.mock.calls.find(([id]) => id === 'access_grant_revoke')?.[1], 'revoke names the session, action and target').toEqual({ sessionId: 's1', action: 'note.read', targetId: 'n1' });
  });

  it('reloads when the grants of its session change and ignores other sessions', async () => {
    await mount([grant('note.read', 'n1')]);
    fake.respond('access_grants_list', []);
    await act(async () => fake.emit({ type: 'access.grants_changed', sessionId: 's2' }));
    expect(byId('access-grants-chip'), 'another session changes nothing').not.toBeNull();
    await act(async () => fake.emit({ type: 'access.grants_changed', sessionId: 's1' }));
    expect(byId('access-grants-chip'), 'the chip goes with the last grant').toBeNull();
  });
});
