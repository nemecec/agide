import { afterEach, describe, expect, it } from 'vitest';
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

it('keeps the session and title of a Labels request', () => {
  const request = { kind: 'session-labels', sessionId: 'sample', title: 'Sample title' } as const;
  openDialog(request);
  expect(currentDialog()).toEqual(request);
});
