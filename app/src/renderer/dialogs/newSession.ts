import { api } from '../api';
import { openDialog, whenDialogEnds } from './dialogStore';

type Outcome = { readonly leafId: string } | { readonly error: string };

/** Who waits for the outcome of the new-session dialog. */
export interface NewSessionCaller {
  /** Only the first answer counts. */
  readonly answer: (outcome: Outcome) => void;
  /** The app creates the session, so the caller gets its outcome, also when another dialog takes the place of this one. */
  creating: boolean;
}

let caller: NewSessionCaller | undefined;
let defaultTitle = 'Claude session';

/** The title the dialog starts with. */
export function newSessionTitle(): string {
  return defaultTitle;
}

/** The caller of the dialog that opens at this moment. */
export function newSessionCaller(): NewSessionCaller | undefined {
  return caller;
}

/**
 * What the tree's "New Claude session" does: opens the new-session dialog and resolves when the dialog creates the
 * session (the leaf id), when the app refuses it after the dialog has gone (the reason), or when the dialog is cancelled or
 * replaced (an empty error, which the tree shows as nothing).
 */
export function startNewSession(folderId: string, title: string): Promise<Outcome> {
  defaultTitle = title;
  return new Promise((resolve) => {
    const own: NewSessionCaller = { answer: resolve, creating: false };
    const request = { kind: 'new-session', folderId } as const;
    caller = own;
    openDialog(request);
    whenDialogEnds(request, () => {
      if (!own.creating) resolve({ error: '' });
    });
  });
}

/** Answers the caller of the dialog that opened last. */
export function finishNewSession(outcome: Outcome): void {
  caller?.answer(outcome);
}

export interface NewSessionRequest {
  readonly folderId: string;
  readonly title: string;
  readonly cwd?: string;
  readonly permissionMode: string;
  readonly confirmBypassPermissions?: boolean;
}

/** Creates the session from the dialog's choices. */
export async function createSession(request: NewSessionRequest): Promise<Outcome> {
  const result = await api().invoke<{ leafId: string }>('session_create', {
    folderId: request.folderId,
    title: request.title,
    ...(request.cwd === undefined || request.cwd.trim() === '' ? {} : { cwd: request.cwd.trim() }),
    permissionMode: request.permissionMode,
    ...(request.confirmBypassPermissions ? { confirmBypassPermissions: true } : {}),
  });
  return result.ok ? { leafId: result.value.leafId } : { error: result.error.message };
}
