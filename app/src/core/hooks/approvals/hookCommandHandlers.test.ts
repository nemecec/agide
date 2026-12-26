import { hookApprovalAnswerInput } from '../hookCommands';
import { describe, expect, it, vi } from 'vitest';
import { CommandError } from '../../commands/types';
import type { CommandContext } from '../../commands/types';
import type { SessionInfo } from '../../session/types';
import type { HookApproval } from '../types';
import { ApprovalError } from './HeldApprovalBroker';
import { createHookCommandHandlers } from './hookCommandHandlers';

const ctx = { caller: { kind: 'ui' } } as unknown as CommandContext;
const answered: HookApproval = { itemId: 'i1', sessionId: 's1', toolName: 'Bash', requestHash: 'h', state: 'answered', openedAt: 'a', expiresAt: 'b' };

function handlers(answer: (itemId: string, decision: unknown) => HookApproval = () => answered, isAssistantSession: (id: string) => boolean = () => false) {
  const setPermissionMode = vi.fn();
  const resolveMode = vi.fn((request: { requested: string; confirmBypassPermissions?: boolean }) => {
    if (request.requested === 'bypassPermissions' && request.confirmBypassPermissions !== true) throw new CommandError('refused', 'confirm');
    return request.requested as never;
  });
  const answerSpy = vi.fn(answer);
  const created = createHookCommandHandlers({
    approvals: { answer: answerSpy },
    sessions: { get: (id) => (id === 's1' ? ({ id } as SessionInfo) : undefined), setPermissionMode },
    resolveMode,
    isAssistantSession,
  });
  return { created, setPermissionMode, resolveMode, answerSpy };
}

describe('hook_approval_answer', () => {
  it('passes an allow without a message and a deny with the message', () => {
    const { created, answerSpy } = handlers();
    created.approvalAnswer({ itemId: 'i1', behavior: 'allow', message: 'ignored' } as never, ctx);
    created.approvalAnswer({ itemId: 'i1', behavior: 'deny', message: 'No' }, ctx);
    created.approvalAnswer({ itemId: 'i1', behavior: 'deny' }, ctx);
    expect(answerSpy.mock.calls.map((call) => call[1]), 'the decision the broker gets').toEqual([{ behavior: 'allow' }, { behavior: 'deny', message: 'No' }, { behavior: 'deny' }]);
  });

  it.each([
    ['not_found', 'not_found'],
    ['not_waiting', 'refused'],
    ['invalid', 'invalid_input'],
    ['superseded', 'invalid_input'],
  ] as const)('answers the broker error %s with the command code %s', (code, expected) => {
    const { created } = handlers(() => {
      throw new ApprovalError(code, 'x');
    });
    expect(() => created.approvalAnswer({ itemId: 'i1', behavior: 'allow' }, ctx), 'the mapped code').toThrow(expect.objectContaining({ code: expected }));
  });

  it('takes the answer of the user for a request of the assistant', () => {
    const { created, answerSpy } = handlers(undefined, () => true);
    expect(created.approvalAnswer({ itemId: 'i1', behavior: 'allow' }, ctx), 'the approval the broker answered').toEqual(answered);
    expect(answerSpy, 'the broker got the answer').toHaveBeenCalledTimes(1);
  });
});

describe('session_set_mode', () => {
  it('stores the mode the permission rule returns', () => {
    const { created, setPermissionMode } = handlers();
    expect(created.setMode({ sessionId: 's1', mode: 'plan' }, ctx), 'the stored mode').toEqual({ sessionId: 's1', permissionMode: 'plan' });
    expect(setPermissionMode, 'kept for the next launch').toHaveBeenCalledWith('s1', 'plan');
  });

  it('passes the bypass confirmation to the rule, and stores nothing when the rule refuses', () => {
    const { created, setPermissionMode, resolveMode } = handlers();
    expect(() => created.setMode({ sessionId: 's1', mode: 'bypassPermissions' }, ctx), 'no confirmation').toThrow(expect.objectContaining({ code: 'refused' }));
    expect(setPermissionMode, 'nothing stored').not.toHaveBeenCalled();
    created.setMode({ sessionId: 's1', mode: 'bypassPermissions', confirmBypassPermissions: true }, ctx);
    expect(resolveMode.mock.calls.at(-1)?.[0], 'the confirmation reaches the rule').toEqual({ requested: 'bypassPermissions', confirmBypassPermissions: true });
  });

  it('answers not_found for an unknown session', () => {
    const { created } = handlers();
    expect(() => created.setMode({ sessionId: 'nope', mode: 'plan' }, ctx), 'unknown session').toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it.each(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const)('refuses the mode %s for a session of the assistant and stores nothing', (mode) => {
    const asked: string[] = [];
    const { created, setPermissionMode, resolveMode } = handlers(undefined, (id) => {
      asked.push(id);
      return true;
    });
    expect(() => created.setMode({ sessionId: 's1', mode, confirmBypassPermissions: true }, ctx), 'the refusal and its text').toThrow(
      expect.objectContaining({ code: 'refused', message: 'The assistant runs in the mode "default"; its mode does not change' }),
    );
    expect(asked, 'the session that was asked about').toEqual(['s1']);
    expect(resolveMode, 'the permission rule is not asked').not.toHaveBeenCalled();
    expect(setPermissionMode, 'no mode is stored').not.toHaveBeenCalled();
  });

  it('answers not_found for an unknown session whose id names the assistant', () => {
    const { created } = handlers(undefined, () => true);
    expect(() => created.setMode({ sessionId: 'nope', mode: 'plan' }, ctx), 'an unknown session comes first').toThrow(expect.objectContaining({ code: 'not_found' }));
  });
});


it('passes the revision the user read to the broker', () => {
  const { created, answerSpy } = handlers(); const revision = 'b'.repeat(64);
  created.approvalAnswer({ itemId: 'i1', behavior: 'allow', revision }, ctx);
  expect(answerSpy, 'revision passed intact').toHaveBeenLastCalledWith('i1', { behavior: 'allow' }, revision);
  created.approvalAnswer({ itemId: 'i1', behavior: 'deny' }, ctx);
  expect(answerSpy, 'missing revision stays undefined').toHaveBeenLastCalledWith('i1', { behavior: 'deny' }, undefined);
  for (const behavior of ['allow', 'deny']) {
    expect(hookApprovalAnswerInput.safeParse({ itemId: 'i1', behavior, revision }).success, 'valid card revision').toBe(true);
    for (const revision of ['', 'b'.repeat(63), 'B'.repeat(64), 1]) expect(hookApprovalAnswerInput.safeParse({ itemId: 'i1', behavior, revision }).success, 'invalid revision').toBe(false);
  }
  const stale = handlers(() => { throw new ApprovalError('superseded', 'Read the changed card'); });
  expect(() => stale.created.approvalAnswer({ itemId: 'i1', behavior: 'allow', revision }, ctx), 'changed card text reaches user').toThrow(expect.objectContaining({ code: 'invalid_input', message: 'Read the changed card' }));
});
