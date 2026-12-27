import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { transcriptCopyName } from '../../core/agents/transcriptFiles';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { removeTempDirs, tempDir } from '../../core/fixtures/tempTrees';
import type { InboxService } from '../../core/inbox/index';
import type { ProviderId } from '../../core/isolation/types';
import type { ProfileService } from '../../core/profile/index';
import { LaunchContributors, type LaunchContext } from '../../core/session/launchContributions';
import type { SessionEvent, SessionInfo, SessionService } from '../../core/session/types';
import { migrate, openStore } from '../../core/store/index';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { TREE_MODULE, treeMigrations } from '../../core/tree/treeMigrations';
import { init } from './agents';

const AT = '2026-11-17T10:00:00.000Z';
const info = (status: SessionInfo['status'] = 'idle'): SessionInfo => ({ id: 's1', folderId: 'f', title: 't', cwd: '/w', launchPath: 'pty', permissionMode: 'default', status, createdAt: AT });
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  removeTempDirs();
});

/** The agents module over the files of one session; `linked` puts a link on the way to the data directory. */
function rig(provider: ProviderId, linked = false) {
  const root = realpathSync(tempDir('agents-roots'));
  mkdirSync(join(root, 'disk'));
  if (linked) symlinkSync(join(root, 'disk'), join(root, 'home'));
  const dataDir = join(root, linked ? 'home' : 'disk', 'data');
  const custom = join(root, 'claude');
  const settings = { provider, claudeDir: custom };
  const containerDir = join(dataDir, 'isolation', 'container', 'claude');
  const db = openStore(':memory:');
  migrate(db, TREE_MODULE, treeMigrations);
  const commands = new CommandRegistry();
  const launch = new LaunchContributors();
  let listener: ((event: SessionEvent) => void) | undefined;
  const sessions = {
    get: (id: string) => (id === 's1' ? info() : undefined),
    list: () => [info()],
    subscribe: (next: (event: SessionEvent) => void) => {
      listener = next;
      return () => { listener = undefined; };
    },
  } as unknown as SessionService;
  const profile = { id: 'default', settings: () => ({ claudeConfig: { mode: 'directory', path: settings.claudeDir }, isolation: { provider: settings.provider } }) } as unknown as ProfileService;
  const start = () => init({ events: createAppEventBus(), commands, db, dataDir }, { tree: new InMemoryTreeService(), sessions, folderOf: () => undefined, inbox: { list: () => [] } as unknown as InboxService, profile, launch });
  let handle = start();
  stops.push(async () => {
    await handle.dispose?.();
    db.close();
  });
  const filesBelow = (claudeDir: string) => {
    const transcript = join(claudeDir, 'projects', 'p', 's1.jsonl');
    const subagents = join(claudeDir, 'projects', 'p', 's1', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'the session' } }) + '\n');
    return { transcript, agent: (id: string) => join(subagents, `agent-${id}.jsonl`) };
  };
  return {
    settings, dataDir, custom, containerDir, filesBelow,
    emit: (event: SessionEvent) => listener?.(event),
    hook: (hookEvent: string, transcript: string, payload: object = {}) => listener?.({ type: 'session.hook', sessionId: 's1', hookEvent, payload: { session_id: 's1', transcript_path: transcript, ...payload } } as SessionEvent),
    launched: async (transcriptConfigDir: string | undefined) => {
      const contribution = await launch.list()[0]!.contribute({ session: info(), hookDir: '/hooks', transcriptConfigDir } as unknown as LaunchContext);
      contribution.onStarted?.();
    },
    outcome: (agentKey: string) => {
      const record = handle.service.store.get({ sessionId: 's1', agentKey });
      return `${record?.state}/${record?.outcome}`;
    },
    view: async (agentKey: string) => {
      const result = await commands.invoke('agents_transcript', { sessionId: 's1', agentKey }, { kind: 'ui' });
      return result.ok ? (result.value as { available: boolean; entries: unknown[] }) : undefined;
    },
    copy: (agentKey: string) => join(dataDir, 'transcripts', 's1', transcriptCopyName(agentKey)),
    restart: async () => {
      await handle.dispose?.();
      handle = start();
    },
  };
}
const interrupted = JSON.stringify({ type: 'user', message: { content: '[Request interrupted by user]' } }) + '\n';

it.each([['container', false], ['local', false], ['srt', true]] as const)('finds the transcripts of a %s profile for outcome, view, copy, finished marker and repair (linked home: %s)', async (provider, linked) => {
  const r = rig(provider, linked);
  const { transcript, agent } = r.filesBelow(provider === 'container' ? r.containerDir : r.custom);
  r.hook('SubagentStart', transcript, { agent_id: 'a1' });
  writeFileSync(agent('a1'), interrupted);
  r.hook('SubagentStop', transcript, { agent_id: 'a1', agent_transcript_path: agent('a1') });
  expect(r.outcome('a1'), 'an interrupted agent').toBe('done/stopped');
  expect(await r.view('a1'), 'the view of the agent').toMatchObject({ available: true, entries: [{ text: '[Request interrupted by user]' }] });
  await vi.waitFor(() => expect(existsSync(r.copy('a1')), 'the copy of the agent').toBe(true));
  r.hook('SubagentStart', transcript, { agent_id: 'a2' });
  writeFileSync(agent('a2').replace('.jsonl', '.meta.json'), '{"finished":true}');
  r.emit({ type: 'session.exited', session: info('exited'), exitCode: 0, signal: null });
  expect(r.outcome('a2'), 'an agent that finished before the exit of the session').toBe('done/completed');
  await vi.waitFor(() => expect(existsSync(r.copy('main')), 'the copy of the session').toBe(true));
  r.hook('SubagentStart', transcript, { agent_id: 'a3', agent_transcript_path: agent('a3') });
  writeFileSync(agent('a3').replace('.jsonl', '.meta.json'), '{"finished":true}');
  await r.restart();
  expect(r.outcome('a3'), 'an agent that finished before the restart').toBe('done/completed');
});

it('keeps the directory of the launch while the settings of the profile change', async () => {
  const r = rig('container');
  const { transcript, agent } = r.filesBelow(r.containerDir);
  await r.launched(r.containerDir);
  r.settings.provider = 'local';
  r.hook('SubagentStart', transcript, { agent_id: 'a1' });
  writeFileSync(agent('a1'), interrupted);
  r.hook('SubagentStop', transcript, { agent_id: 'a1', agent_transcript_path: agent('a1') });
  expect(r.outcome('a1'), 'an interrupted agent').toBe('done/stopped');
  await vi.waitFor(() => expect(existsSync(r.copy('a1')), 'the copy of the agent').toBe(true));
  r.hook('SubagentStart', transcript, { agent_id: 'a2' });
  writeFileSync(agent('a2').replace('.jsonl', '.meta.json'), '{"finished":true}');
  r.emit({ type: 'session.exited', session: info('exited'), exitCode: 0, signal: null });
  expect(r.outcome('a2'), 'an agent that finished before the exit of the session').toBe('done/completed');
});

it('reads nothing of another Claude directory', async () => {
  const r = rig('container');
  const { transcript, agent } = r.filesBelow(r.custom);
  r.hook('SubagentStart', transcript, { agent_id: 'a1' });
  writeFileSync(agent('a1'), interrupted);
  r.hook('SubagentStop', transcript, { agent_id: 'a1', agent_transcript_path: agent('a1') });
  expect(await r.view('a1'), 'the view of a file in the directory of the user').toMatchObject({ available: false });
  expect(existsSync(dirname(r.copy('a1'))), 'no copy is made').toBe(false);
});


it('repairs and views the launch directory after a restart with another provider', async () => {
  const r = rig('container');
  const { transcript, agent } = r.filesBelow(r.containerDir);
  await r.launched(r.containerDir);
  r.hook('SubagentStart', transcript, { agent_id: 'a1', agent_transcript_path: agent('a1') });
  writeFileSync(agent('a1'), interrupted);
  writeFileSync(agent('a1').replace('.jsonl', '.meta.json'), '{"finished":true}');
  r.settings.provider = 'local';
  await r.restart();
  expect(r.outcome('a1')).toBe('done/completed');
  expect(await r.view('a1')).toMatchObject({ available: true, entries: [{ text: '[Request interrupted by user]' }] });
});
