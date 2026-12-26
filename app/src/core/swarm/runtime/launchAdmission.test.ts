import { expect, it, vi } from 'vitest';
import { StreamAgentRuntime } from './StreamAgentRuntime';
import type { AgentLaunchSpec } from './types';

const spec: AgentLaunchSpec = {
  sessionId: 'session', folderId: 'folder', title: 'Agent', cwd: '/work', model: 'sonnet', effort: 'medium',
  permissionMode: 'auto', maxBudgetUsd: 1, maxTurnsPerMessage: 10, connectors: false, denyRules: [], addDirs: [], firstMessage: 'Work',
};

it.each(['launch', 'resume'] as const)('%s refuses unsafe values before accessing the session service', async (method) => {
  const unexpected = () => { throw new Error('unexpected session access'); };
  const sessions = { create: vi.fn(unexpected), resume: vi.fn(unexpected), get: vi.fn(unexpected), close: vi.fn(unexpected), setPermissionMode: vi.fn(unexpected) };
  const declareToolSet = vi.fn();
  const runtime = new StreamAgentRuntime({ sessions, declareToolSet });
  for (const value of ['--help', 'bad\nvalue', 'bad\n', 'bad\0value', 'bad\x85value']) {
    for (const input of [{ ...spec, model: value }, { ...spec, effort: value as AgentLaunchSpec['effort'] }, { ...spec, cwd: value }, { ...spec, addDirs: [value] }]) {
      await expect(runtime[method](input)).rejects.toMatchObject({ name: 'ZodError' });
    }
  }
  for (const call of Object.values(sessions)) expect(call).not.toHaveBeenCalled();
  expect(declareToolSet).not.toHaveBeenCalled();
});
