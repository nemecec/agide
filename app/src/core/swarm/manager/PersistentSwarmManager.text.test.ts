import { expect, it, vi } from 'vitest';
import type { RuntimeEvent } from '../runtime/types';
import { probe, swarmOf, UI } from './managerProbe';

it('cuts denied tool names at a whole character', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([{ name: 'a', prompt: '/sleep 10000', workspace: 'scratch' }]) }, UI);
  const sessionId = p.row('a').session_id!;
  const runtime = p.runtime as unknown as { emit(event: RuntimeEvent): void };
  runtime.emit({ type: 'result', sessionId, result: { subtype: 'success', isError: false, terminalReason: 'completed', totalCostUsd: 0, numTurns: 1, text: undefined, errors: [], permissionDenials: [{ tool_name: 'x'.repeat(199) + '😀end' }], interrupted: true } });
  expect(p.manager.reviewInputs(swarmId)?.agents.get('a')?.deniedTools).toEqual(['x'.repeat(199)]);
});

it('cuts failure details at a whole character', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([{ name: 'a', prompt: '/sleep 10000', workspace: 'scratch' }]) }, UI);
  const sessionId = p.row('a').session_id!;
  const runtime = p.runtime as unknown as { emit(event: RuntimeEvent): void };
  vi.spyOn(p.runtime, 'stop').mockImplementation(async () => runtime.emit({ type: 'exited', sessionId, code: 1, signal: null, byApp: true }));
  runtime.emit({ type: 'result', sessionId, result: { subtype: 'error_during_execution', isError: true, terminalReason: 'api_error', totalCostUsd: 0, numTurns: 1, text: undefined, errors: ['x'.repeat(1999) + '😀end'], permissionDenials: [], interrupted: false } });
  await vi.waitFor(() => expect(p.manager.status(swarmId, UI).agents[0]?.state).toBe('failed'));
  expect(p.inbox.list({ kinds: ['failure'] })[0]?.details).toBe('x'.repeat(1999));
});
