import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { StreamAgentRuntime } from '../swarm/runtime/StreamAgentRuntime';
import type { AgentLaunchSpec } from '../swarm/runtime/types';

vi.mock('node:child_process', () => ({ spawn: vi.fn(() => { throw new Error('unexpected process'); }) }));

it('stream runtime checks cancellation after command preparation before spawning', async () => {
  const runtime = new StreamAgentRuntime({ sessions: {} as never });
  (runtime as unknown as { specs: Map<string, AgentLaunchSpec> }).specs.set('alpha', {} as AgentLaunchSpec);
  const beforeSpawn = vi.fn(() => { throw new Error('session was closed'); });
  await expect(runtime.spawn({
    session: { id: 'alpha', cwd: '/work' } as never, resume: false, args: [], env: {}, beforeSpawn,
    environment: { processCommand: async () => ({ file: '/bin/sh', args: [], cwd: '/work', env: {} }) } as never,
  }), 'closed launch is refused').rejects.toThrow('session was closed');
  expect(beforeSpawn, 'cancellation is checked').toHaveBeenCalledOnce();
  expect(spawn, 'no child starts').not.toHaveBeenCalled();
});

it('swarm launch passes a cancelled session error to its caller', async () => {
  const runtime = new StreamAgentRuntime({ sessions: { create: async () => { throw new Error('session was closed'); } } as never });
  const spec: AgentLaunchSpec = {
    sessionId: 'alpha', folderId: 'folder', title: 'Alpha', cwd: '/work', model: 'sonnet', effort: 'medium', permissionMode: 'default',
    maxBudgetUsd: 1, maxTurnsPerMessage: 1, connectors: false, denyRules: [], addDirs: [], firstMessage: 'Start.',
  };
  await expect(runtime.launch(spec), 'swarm caller receives cancellation').rejects.toThrow('session was closed');
});
