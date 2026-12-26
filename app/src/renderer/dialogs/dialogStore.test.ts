import { afterEach, describe, expect, it } from 'vitest';
import type { SwarmDefinitionInput } from '../../core/swarm/definition';
import { closeDialog, currentDialog, openDialog } from './dialogStore';

afterEach(closeDialog);

describe('dialog store', () => {
  it('keeps the source of a New task request', () => {
    openDialog({ kind: 'new-task', parentFolderId: 'f1', source: 'ABC-12' });
    expect(currentDialog(), 'the request as given').toEqual({ kind: 'new-task', parentFolderId: 'f1', source: 'ABC-12' });
  });

  it('shows one dialog at a time and closes it', () => {
    openDialog({ kind: 'new-task', parentFolderId: null });
    openDialog({ kind: 'settings' });
    expect(currentDialog(), 'the later request replaces the earlier one').toEqual({ kind: 'settings' });
    closeDialog();
    expect(currentDialog(), 'closed').toBeNull();
  });
});

it('keeps the draft of a New swarm request and gives a later request without one none', () => {
  const draft: SwarmDefinitionInput = { version: 1, goal: 'Fix the check', budget: { usdTotal: 3 }, agents: [{ name: 'fixer', prompt: 'Fix it.' }] };
  openDialog({ kind: 'new-swarm', parentFolderId: null, draft });
  expect(currentDialog(), 'the request as given').toEqual({ kind: 'new-swarm', parentFolderId: null, draft });
  closeDialog();
  openDialog({ kind: 'new-swarm', parentFolderId: null });
  expect(currentDialog(), 'a plain request has no draft').toEqual({ kind: 'new-swarm', parentFolderId: null });
});

it('keeps the session and title of a Labels request', () => {
  const request = { kind: 'session-labels', sessionId: 'sample', title: 'Sample title' } as const;
  openDialog(request);
  expect(currentDialog()).toEqual(request);
});

for (const kind of ['assistant-titles', 'assistant-remove'] as const) it(`stores ${kind}`, () => {
  openDialog({ kind });
  expect(currentDialog(), 'assistant request retained').toEqual({ kind });
});
