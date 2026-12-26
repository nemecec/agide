import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '../../session/types';
import { BackgroundTaskCounts, coordSessionsOf } from './sessionPorts';

type Facts = Pick<SessionInfo, 'title' | 'status' | 'statusSince' | 'backgroundTasks' | 'launchPath' | 'folderId'>;
/** A session whose leaf lies at the top level: its folder is the one it came from. */
const AT_TOP = 'top';

function setup(sessions: Record<string, Facts>) {
  const counts = new BackgroundTaskCounts();
  const port = coordSessionsOf({ session: (id) => sessions[id], folderOf: (id) => (id === AT_TOP ? undefined : sessions[id]?.folderId), folderWithin: (folder, ancestor) => folder === ancestor || (folder === 'child' && ancestor === 'parent'), streamTasks: (id) => counts.get(id) });
  return { counts, port };
}

const at = '2026-12-06T09:00:00.000Z';

describe('the session port of the lease service (coordinates: SessionInfo and the runtime events)', () => {
  it('reads the idle time from the last status change while idle, and the Stop count of a PTY session', () => {
    const { port } = setup({ pty: { title: 'PTY', status: 'idle', statusSince: at, backgroundTasks: 2, launchPath: 'pty', folderId: 'parent' }, busy: { title: 'B', status: 'busy', statusSince: at, launchPath: 'pty', folderId: 'parent' } });
    expect(port.info('pty'), 'idle with two tasks').toEqual({ title: 'PTY', status: 'idle', idleSince: at, backgroundTasks: 2 });
    expect(port.info('busy'), 'not idle, an unknown count counts as none').toEqual({ title: 'B', status: 'busy', backgroundTasks: 0 });
    expect(port.info('none'), 'unknown').toBeUndefined();
  });

  it('takes the count of a stream-json session from the latest background_tasks event until its process exits', () => {
    const { counts, port } = setup({ agent: { title: 'A', status: 'idle', statusSince: at, backgroundTasks: 5, launchPath: 'stream-json', folderId: 'parent' } });
    expect(port.info('agent')?.backgroundTasks, 'no event yet: none, whatever SessionInfo says').toBe(0);
    counts.observe({ type: 'background_tasks', sessionId: 'agent', tasks: [{ task_id: 'a' }, { task_id: 'b' }] });
    expect(port.info('agent')?.backgroundTasks, 'the event').toBe(2);
    counts.observe({ type: 'background_tasks', sessionId: 'agent', tasks: [] });
    expect(port.info('agent')?.backgroundTasks, 'an empty list').toBe(0);
    counts.observe({ type: 'background_tasks', sessionId: 'agent', tasks: [{ task_id: 'c' }] });
    counts.observe({ type: 'exited', sessionId: 'agent', code: 0, signal: null, byApp: false });
    expect(counts.get('agent'), 'dropped at the exit').toBeUndefined();
    counts.observe({ type: 'background_tasks', sessionId: 'agent', tasks: [{ task_id: 'c' }] });
    counts.forget('agent');
    expect(counts.get('agent'), 'dropped when the session ends').toBeUndefined();
    counts.observe({ type: 'background_tasks', sessionId: 'agent', tasks: [{ task_id: 'd' }] });
    counts.observe({ type: 'started', sessionId: 'agent', pid: 7, resumed: true });
    expect(counts.get('agent'), 'another runtime event leaves the count').toBe(1);
  });

  it("tests the session's folder against a resource's folder", () => {
    const { port } = setup({ s: { title: 'S', status: 'idle', launchPath: 'pty', folderId: 'child' }, [AT_TOP]: { title: 'T', status: 'idle', launchPath: 'pty', folderId: 'child' } });
    expect([port.isWithin('s', 'parent'), port.isWithin('s', 'child'), port.isWithin('s', 'other'), port.isWithin('none', 'parent')], 'within, the folder itself, outside, unknown').toEqual([true, true, false, false]);
    expect(port.isWithin(AT_TOP, 'child'), 'a session at the top level is not within the folder it came from').toBe(false);
  });
});

it('takes scope from the present folder even when the stored session names its former folder', () => {
  const port = coordSessionsOf({ session: () => ({ title: 'S', status: 'idle', folderId: 'old', launchPath: 'pty' }), folderOf: () => undefined, folderWithin: (folder, ancestor) => folder === ancestor, streamTasks: () => undefined });
  expect(port.isWithin('s', 'old')).toBe(false);
});
