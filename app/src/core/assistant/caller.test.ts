import { beforeEach, describe, expect, it } from 'vitest';
import { CommandError, type Caller } from '../commands/types';
import { openStore } from '../store/index';
import { InMemoryTreeService } from '../tree/index';
import { derivedCaller, refuseAssistantSession, requireAssistant, type AssistantCaller } from './caller';
import { AssistantRegistry } from './registry';

let registry: AssistantRegistry;
beforeEach(() => {
  registry = new AssistantRegistry({ db: openStore(':memory:'), tree: new InMemoryTreeService() });
});

const ui: Caller = { kind: 'ui' };
const assistant: AssistantCaller = { kind: 'mcp', sessionId: 's1', folderId: 'f1', toolSet: 'assistant' };

const codeOf = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof CommandError ? error.code : 'other';
  }
};

describe('requireAssistant', () => {
  it('returns the caller of the current session with the tool set of the assistant', () => {
    registry.begin('s1', 'f1');
    expect(requireAssistant(assistant, registry), 'the assistant').toBe(assistant);
  });

  it('refuses every other caller', () => {
    registry.begin('s0', 'f1');
    registry.begin('s1', 'f1');
    const callers: readonly (readonly [string, Caller])[] = [
      ['another session with the tool set', { ...assistant, sessionId: 's2' }],
      ['a former assistant session', { ...assistant, sessionId: 's0' }],
      ['the session without a tool set', { kind: 'mcp', sessionId: 's1', folderId: 'f1' }],
      ['the session with the default set', { ...assistant, toolSet: 'default' }],
      ['the user', ui],
    ];
    for (const [who, caller] of callers) expect(codeOf(() => requireAssistant(caller, registry)), who).toBe('refused');
  });

  it('refuses everybody while no session is the current one', () => {
    expect(codeOf(() => requireAssistant(assistant, registry)), 'before a session has begun').toBe('refused');
    registry.begin('s1', 'f1');
    registry.clear('s1');
    expect(codeOf(() => requireAssistant(assistant, registry)), 'after the session ended').toBe('refused');
    expect(codeOf(() => requireAssistant(ui, registry)), 'the user').toBe('refused');
  });
});

describe('derivedCaller', () => {
  it('changes the folder and nothing else', () => {
    expect(derivedCaller(assistant, 'f2'), 'the assistant in the chosen folder').toEqual({ kind: 'mcp', sessionId: 's1', folderId: 'f2', toolSet: 'assistant' });
    expect(assistant.folderId, 'the given caller').toBe('f1');
  });
});

describe('refuseAssistantSession', () => {
  it('refuses an agent that names a session of the assistant, a former one too', () => {
    registry.begin('s1', 'f1');
    registry.clear('s1');
    const agents: readonly (readonly [string, Caller])[] = [
      ['a caller without a tool set', { kind: 'mcp', sessionId: 's9', folderId: 'f1' }],
      ['a caller with the default set', { kind: 'mcp', sessionId: 's9', folderId: 'f1', toolSet: 'default' }],
      ['a worker', { kind: 'mcp', sessionId: 's9', folderId: 'f1', toolSet: 'worker' }],
    ];
    for (const [who, caller] of agents) expect(codeOf(() => refuseAssistantSession(registry, caller, 's1')), who).toBe('out_of_scope');
  });

  it('passes the user, the assistant and a session that is not the assistant\'s', () => {
    registry.begin('s1', 'f1');
    expect(codeOf(() => refuseAssistantSession(registry, ui, 's1')), 'the user').toBeUndefined();
    expect(codeOf(() => refuseAssistantSession(registry, assistant, 's1')), 'the assistant').toBeUndefined();
    expect(codeOf(() => refuseAssistantSession(registry, { kind: 'mcp', sessionId: 's9', folderId: 'f1' }, 's2')), 'a session without a row').toBeUndefined();
  });
});
