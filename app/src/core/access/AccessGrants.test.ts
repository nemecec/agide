import { describe, expect, it } from 'vitest';
import { AccessGrants } from './AccessGrants';
import type { AccessAction, AccessGrant } from './types';

const grant = (sessionId: string, action: AccessAction, targetId: string, effect: 'allow' | 'deny' = 'allow'): AccessGrant => ({
  sessionId,
  action,
  target: { kind: action.startsWith('note') ? 'note' : 'mount', id: targetId, nodeId: `node-${targetId}` },
  effect,
  requestId: `r-${sessionId}-${targetId}`,
  createdAt: '2026-12-01T10:00:00.000Z',
});

describe('AccessGrants', () => {
  it('finds a grant by session, action and target only', () => {
    const grants = new AccessGrants();
    grants.add(grant('s1', 'note.read', 't1'));
    expect(grants.find('s1', 'note.read', 't1')?.effect, 'the key that was granted').toBe('allow');
    expect(grants.find('s2', 'note.read', 't1'), 'another session').toBeUndefined();
    expect(grants.find('s1', 'note.change', 't1'), 'another action').toBeUndefined();
    expect(grants.find('s1', 'note.read', 't2'), 'another target').toBeUndefined();
  });

  it('keeps one grant per key: a later effect replaces the earlier one', () => {
    const grants = new AccessGrants();
    grants.add(grant('s1', 'note.read', 't1', 'deny'));
    grants.add(grant('s1', 'note.read', 't1', 'allow'));
    expect(grants.all('s1').map((entry) => entry.effect), 'one grant with the later effect').toEqual(['allow']);
  });

  it('revokes the grant of the named session only when another session holds the same action and target', () => {
    const grants = new AccessGrants();
    grants.add(grant('s1', 'note.read', 't1'));
    grants.add(grant('s2', 'note.read', 't1'));
    expect(grants.revoke('s2', 'note.read', 't1'), 'the grant of s2 ends').toBe(true);
    expect(grants.find('s1', 'note.read', 't1')?.effect, 'the grant of s1 for the same action and target stays').toBe('allow');
    expect(grants.find('s2', 'note.read', 't1'), 'the grant of s2 is gone').toBeUndefined();
  });

  it('ends the grants of a session, of a target and one by revoke, and tells listeners per session', () => {
    const grants = new AccessGrants();
    const told: string[] = [];
    const off = grants.subscribe((sessionId) => told.push(sessionId));
    grants.add(grant('s1', 'note.read', 't1'));
    grants.add(grant('s1', 'mount.read', 'm1'));
    grants.add(grant('s2', 'note.read', 't1'));
    grants.add(grant('s2', 'note.read', 't2'));
    told.length = 0;
    grants.endTarget('t1');
    expect(grants.all().map((entry) => `${entry.sessionId}/${entry.target.id}`), 'the grants of the removed target are gone').toEqual(['s1/m1', 's2/t2']);
    expect(told.sort(), 'each session with a lost grant is told once').toEqual(['s1', 's2']);
    told.length = 0;
    grants.endSession('s1');
    expect(grants.all('s1'), 'the exit of the session ends its grants').toEqual([]);
    expect(told, 'the session is told').toEqual(['s1']);
    expect(grants.revoke('s2', 'note.read', 't2'), 'revoke ends a held grant').toBe(true);
    expect(grants.revoke('s2', 'note.read', 't2'), 'and reports a missing one').toBe(false);
    told.length = 0;
    grants.endSession('s3');
    expect(told, 'a session without grants is not told').toEqual([]);
    off();
    grants.add(grant('s1', 'note.read', 't1'));
    expect(told, 'an unsubscribed listener hears nothing').toEqual([]);
  });
});
