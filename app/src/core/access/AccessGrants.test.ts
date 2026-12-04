import { describe, expect, it } from 'vitest';
import { AccessGrants } from './AccessGrants';
import type { AccessAction, AccessGrant } from './types';

const grant = (sessionId: string, action: AccessAction, targetId: string, effect: 'allow' | 'deny' = 'allow', path?: string): AccessGrant => ({
  sessionId,
  action,
  target: { kind: action.startsWith('note') ? 'note' : 'mount', id: targetId, nodeId: `node-${targetId}`, ...(path === undefined ? {} : { path }) },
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

  it('finds a grant of a mount by its path too, and reads a grant without a path as the root', () => {
    const grants = new AccessGrants();
    grants.add(grant('s1', 'mount.read', 'm1', 'allow', 'a.md'));
    grants.add(grant('s1', 'mount.read', 'm1', 'deny', 'b.md'));
    expect(grants.find('s1', 'mount.read', 'm1', 'a.md')?.effect, 'the path that was granted').toBe('allow');
    expect(grants.find('s1', 'mount.read', 'm1', 'b.md')?.effect, 'the path that was denied').toBe('deny');
    expect(grants.find('s1', 'mount.read', 'm1', 'c.md'), 'another path').toBeUndefined();
    expect(grants.find('s1', 'mount.read', 'm1'), 'the root is another path than a file').toBeUndefined();
    expect(grants.find('s1', 'mount.read', 'm2', 'a.md'), 'the same path of another mount').toBeUndefined();
    grants.add(grant('s1', 'mount.write', 'm1'));
    expect(grants.find('s1', 'mount.write', 'm1', '')?.effect, 'a grant without a path is the grant of the root').toBe('allow');
  });

  it('keeps one grant per session, action, target and path, so a later effect replaces the earlier one of the same path only', () => {
    const grants = new AccessGrants();
    grants.add(grant('s1', 'mount.read', 'm1', 'deny', 'a.md'));
    grants.add(grant('s1', 'mount.read', 'm1', 'allow', 'b.md'));
    grants.add(grant('s1', 'mount.read', 'm1', 'allow', 'a.md'));
    expect(grants.all('s1').map((entry) => `${entry.target.path}/${entry.effect}`).sort(), 'two paths, each with one effect').toEqual(['a.md/allow', 'b.md/allow']);
  });

  it('revokes the grant of one path with a path, and every grant of the session, action and target without one', () => {
    const grants = new AccessGrants();
    const told: string[] = [];
    grants.add(grant('s1', 'mount.read', 'm1', 'allow', 'a.md'));
    grants.add(grant('s1', 'mount.read', 'm1', 'deny', 'b.md'));
    grants.add(grant('s1', 'mount.read', 'm2', 'allow', 'a.md'));
    grants.add(grant('s1', 'mount.write', 'm1', 'allow', 'a.md'));
    grants.add(grant('s2', 'mount.read', 'm1', 'allow', 'a.md'));
    grants.subscribe((sessionId) => told.push(sessionId));
    expect(grants.revoke('s1', 'mount.read', 'm1', 'c.md'), 'a path without a grant').toBe(false);
    expect(told, 'nobody is told of nothing').toEqual([]);
    expect(grants.revoke('s1', 'mount.read', 'm1', 'a.md'), 'the grant of the path ends').toBe(true);
    expect(grants.find('s1', 'mount.read', 'm1', 'b.md')?.effect, 'the quiet deny of another path stays').toBe('deny');
    expect(told, 'the session is told once').toEqual(['s1']);
    grants.add(grant('s1', 'mount.read', 'm1', 'allow', 'a.md'));
    told.length = 0;
    expect(grants.revoke('s1', 'mount.read', 'm1'), 'without a path every grant of the session, action and target ends').toBe(true);
    expect(grants.all().map((entry) => `${entry.sessionId}/${entry.action}/${entry.target.id}/${entry.target.path}`).sort(), 'the other actions, targets and sessions stay').toEqual([
      's1/mount.read/m2/a.md',
      's1/mount.write/m1/a.md',
      's2/mount.read/m1/a.md',
    ]);
    expect(told, 'the session is told once for both grants').toEqual(['s1']);
    expect(grants.revoke('s1', 'mount.read', 'm1'), 'a second revoke finds none').toBe(false);
  });

  it('ends the grants of every path of a target', () => {
    const grants = new AccessGrants();
    grants.add(grant('s1', 'mount.read', 'm1', 'allow', 'a.md'));
    grants.add(grant('s1', 'mount.write', 'm1', 'allow', 'b.md'));
    grants.add(grant('s2', 'mount.read', 'm1', 'deny', 'c.md'));
    grants.add(grant('s1', 'mount.read', 'm2', 'allow', 'a.md'));
    grants.endTarget('m1');
    expect(grants.all().map((entry) => entry.target.id), 'only the other mount keeps its grant').toEqual(['m2']);
  });
});
