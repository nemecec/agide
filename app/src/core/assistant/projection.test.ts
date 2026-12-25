import { describe, expect, it } from 'vitest';
import { CommandError } from '../commands/types';
import type { FolderNode } from '../tree/types';
import { descriptorOf, inboxSummary, KNOWN_ORIGINS, knownRef, nodeView, type ProjectionFacts } from './projection';

describe('KNOWN_ORIGINS', () => {
  it('equals the complete origin list of section 3.3', () => {
    expect(KNOWN_ORIGINS, 'the origins in the record').toEqual([
      'setup',
      'usage',
      'tasks:agent_cap',
      'tasks:trust',
      'coord:wait',
      'coord:floor',
      'assistant:suggestion',
      'assistant:rule',
      'assistant:budget',
      'hook:PermissionRequest',
      'hook:Stop',
      'hook:StopFailure',
      'hook:SubagentStop',
      'hook:SessionEnd',
      'hook:Notification:idle_prompt',
      'hook:Notification:permission_prompt',
      'hook:Notification:elicitation_dialog',
      'hook:Notification:auth_storage_failure',
      'hooks:terminal_dialog',
      'hooks:terminal_dialog_other',
      'hooks:mode_bypass',
      'gate:deny',
      'gate:sandbox',
      'gate:notify',
      'mcp:inbox_post',
      'mcp:inbox_ask',
      'access:request',
      'browser:approval',
      'browser:extension',
      'browser:other',
      'app:mounts',
      'app:notes',
      'review:policy',
      'review:capture',
      'review:changeset',
      'review:repo',
      'review:base',
      'review:base_no_tests',
      'reminder',
      'schedule',
      'swarm',
      'swarm:can_use_tool',
    ]);
  });

  it('leaves out the names that KnownOrigin adds and the answer for an unknown origin', () => {
    const names: readonly string[] = KNOWN_ORIGINS;
    expect(names.filter((name) => name === 'other' || name.startsWith('janitor:')), 'names outside the list').toEqual([]);
  });
});

describe('the projection', () => {
  const node: FolderNode = { kind: 'folder', id: 'f1', parentId: null, title: 'Work', titleSource: 'user', order: 0 };
  const facts: ProjectionFacts = {
    now: new Date('2026-12-25T10:00:00.000Z'),
    session: () => undefined,
    openItems: () => ({ approval: 0, input: 0 }),
    startedByAssistant: () => false,
    task: () => undefined,
    labels: () => [],
    tabUrl: () => undefined,
    isProject: () => false,
    userReferences: [],
  };

  it.each([
    ['nodeView', () => nodeView(node, facts)],
    ['descriptorOf', () => descriptorOf(node, facts)],
    ['knownRef', () => knownRef('acme/api#42', [])],
    ['inboxSummary', () => inboxSummary([])],
  ])('answers not_built for %s', (name, run) => {
    const answer = (): string => {
      try {
        run();
        return 'an answer';
      } catch (error) {
        return error instanceof CommandError ? error.code : 'another error';
      }
    };
    expect(answer(), `the code of ${name}`).toBe('not_built');
  });
});
