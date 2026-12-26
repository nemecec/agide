import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryHookEndpoint } from '../InMemoryHookEndpoint';
import type { PermissionMode, SessionEvent, SessionInfo } from '../../session/types';
import { SessionModeSource, type ModeReportedEvent } from './SessionModeSource';

const AT = new Date('2026-12-04T10:00:00Z');
let endpoint: InMemoryHookEndpoint;
let stored: Map<string, PermissionMode>;
let sessionListeners: ((event: SessionEvent) => void)[];
let emitted: ModeReportedEvent[];
let source: SessionModeSource;
let token: string;

const info = (id: string): SessionInfo => ({ id, permissionMode: stored.get(id) }) as SessionInfo;
const sessionEvent = (event: SessionEvent) => sessionListeners.forEach((listener) => listener(event));
const launch = (id: string, mode: PermissionMode) => {
  stored.set(id, mode);
  sessionEvent({ type: 'session.created', session: info(id) });
};

beforeEach(() => {
  endpoint = new InMemoryHookEndpoint({ now: () => AT });
  stored = new Map();
  sessionListeners = [];
  emitted = [];
  source = new SessionModeSource({
    endpoint,
    sessions: {
      get: (id) => (stored.has(id) ? info(id) : undefined),
      setPermissionMode: (id, mode) => void stored.set(id, mode),
      subscribe: (listener) => {
        sessionListeners.push(listener);
        return () => { sessionListeners = sessionListeners.filter((item) => item !== listener); };
      },
    },
    emit: (event) => emitted.push(event),
    now: () => AT,
  });
  token = endpoint.grant('s1').token;
});

const hook = (mode: unknown, event = 'PreToolUse') => endpoint.receive({ sessionId: 's1', token, body: JSON.stringify({ session_id: 's1', hook_event_name: event, permission_mode: mode, tool_name: 'Read', tool_input: {} }) });

describe('the mode a session reports over http', () => {
  it('stores a stricter or equal mode for the next launch and puts the report on the bus', async () => {
    launch('s1', 'acceptEdits');
    await hook('plan');
    expect(stored.get('s1'), 'a stricter mode is kept for the next launch').toBe('plan');
    expect(emitted, 'one report with the launch mode').toEqual([{ type: 'session.mode_reported', sessionId: 's1', reported: { mode: 'plan', at: AT.toISOString(), transport: 'http' }, launchMode: 'acceptEdits' }]);
    await hook('acceptEdits');
    expect(stored.get('s1'), 'back to the launch mode, which is at the launch rank').toBe('acceptEdits');
    expect(source.launchMode('s1'), 'a stored report does not move the launch mode').toBe('acceptEdits');
  });

  it('shows a looser mode and never stores it', async () => {
    launch('s1', 'default');
    await hook('auto');
    expect(stored.get('s1'), 'the stored mode stays').toBe('default');
    expect(source.reported('s1')?.mode, 'the report is shown').toBe('auto');
    expect(emitted.at(-1)?.launchMode, 'the chip compares with the launch mode').toBe('default');
  });

  it('puts a report on the bus only when the mode changes', async () => {
    launch('s1', 'default');
    await hook('default');
    await hook('default', 'PostToolUse');
    expect(emitted, 'one event for the same mode').toHaveLength(1);
    await hook('plan');
    expect(emitted.map((event) => event.reported.mode), 'a change is a new event').toEqual(['default', 'plan']);
  });

  it('ignores a payload without a mode of the app', async () => {
    launch('s1', 'default');
    await hook('nonsense');
    await hook(undefined);
    expect([emitted, stored.get('s1')], 'nothing reported, nothing stored').toEqual([[], 'default']);
  });

  it('takes no mode from the hook events of the session service, which also carry payload files of inbox-dir', () => {
    launch('s1', 'acceptEdits');
    sessionEvent({ type: 'session.hook', sessionId: 's1', hookEvent: 'PreToolUse', payload: { hook_event_name: 'PreToolUse', permission_mode: 'plan' } } as SessionEvent);
    expect([emitted, stored.get('s1')], 'a file payload is never a mode source').toEqual([[], 'acceptEdits']);
  });

  it('takes no mode from a request the endpoint refused, such as a payload without the session token', async () => {
    launch('s1', 'bypassPermissions');
    await endpoint.receive({ sessionId: 's1', token: 'wrong', body: JSON.stringify({ hook_event_name: 'PreToolUse', permission_mode: 'plan' }) });
    expect([emitted, stored.get('s1')], 'only authenticated http requests are a source').toEqual([[], 'bypassPermissions']);
  });
});

describe('the launch mode', () => {
  it('starts again at a resume, so the stricter mode of the last run is the new launch mode', async () => {
    launch('s1', 'auto');
    await hook('default');
    expect(stored.get('s1'), 'stored for the next launch').toBe('default');
    sessionEvent({ type: 'session.status_changed', session: info('s1'), previous: 'exited' });
    expect([source.launchMode('s1'), source.reported('s1')], 'the new process has its own launch mode and no report yet').toEqual(['default', undefined]);
    await hook('auto');
    expect(stored.get('s1'), 'auto is now looser than the launch').toBe('default');
  });

  it('takes the stored mode of a process launched before the source, and keeps it while the process runs', async () => {
    stored.set('s1', 'acceptEdits');
    await hook('plan');
    await hook('default');
    expect(stored.get('s1'), 'default is at or below the first launch mode').toBe('default');
    expect(source.launchMode('s1'), 'still the mode of the launch').toBe('acceptEdits');
  });

  it('forgets a closed session', async () => {
    launch('s1', 'default');
    await hook('plan');
    sessionEvent({ type: 'session.closed', sessionId: 's1' });
    stored.delete('s1');
    expect([source.launchMode('s1'), source.reported('s1')], 'nothing left').toEqual([undefined, undefined]);
    await hook('plan');
    expect(emitted, 'no report for an unknown session').toHaveLength(1);
  });
});

describe('the report on the session', () => {
  it('adds the latest report of the current process to the session info, for a window that did not see the event', async () => {
    launch('s1', 'default');
    expect(source.withReport(info('s1')), 'no report yet: the info as it is').toEqual(info('s1'));
    await hook('bypassPermissions');
    expect(source.withReport(info('s1')).reportedMode, 'the looser report').toEqual({ mode: 'bypassPermissions', at: AT.toISOString(), transport: 'http' });
    expect(source.withReport(info('s2')).reportedMode, 'another session has none').toBeUndefined();
    sessionEvent({ type: 'session.status_changed', session: info('s1'), previous: 'exited' });
    expect(source.withReport(info('s1')).reportedMode, 'a resumed process has not reported yet').toBeUndefined();
  });
});

it('keeps the launch mode and the report when the status of a running process changes', async () => {
  launch('s1', 'auto');
  await hook('plan');
  sessionEvent({ type: 'session.status_changed', session: info('s1'), previous: 'busy' });
  expect(source.launchMode('s1'), 'the mode of the launch').toBe('auto');
  expect(source.reported('s1')?.mode, 'the report').toBe('plan');
  await hook('acceptEdits');
  expect(stored.get('s1'), 'a mode below the launch mode is stored, though it is above the last report').toBe('acceptEdits');
});

it('listens to neither the sessions nor the hooks after the dispose', async () => {
  launch('s1', 'auto');
  await hook('plan');
  const before = [...emitted];
  source.dispose();
  sessionEvent({ type: 'session.status_changed', session: info('s1'), previous: 'exited' });
  expect(source.launchMode('s1'), 'a resume is not seen').toBe('auto');
  await hook('acceptEdits');
  expect(stored.get('s1'), 'a report is not stored').toBe('plan');
  expect(emitted, 'and not put on the bus').toEqual(before);
});
