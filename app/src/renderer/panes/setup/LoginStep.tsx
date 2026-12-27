import { openSurface } from '../openSurface';
import { useEffect, useState } from 'react';
import type { SetupLoginStartResult, StepStatus } from '../../../core/setup/types';
import { SURFACE_CLAUDE_SESSION } from '../../../core/surfaces/types';
import type { SessionInfo, SessionStatus } from '../../../core/session/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { useTreeNodes } from '../useTreeNodes';
import type { LayoutViewState } from '../../layout/useLayoutState';
import { newestLiveSession, PERMISSION_MODE_NOTE } from './setupModel';
import { refreshSetup } from './setupStore';

/**
 * The statuses of all sessions: listed once, then kept current by status events. A closed session has none. An event that comes
 * before the list is newer than the list.
 */
function useSessionStatuses(): ReadonlyMap<string, SessionStatus> {
  const [statuses, setStatuses] = useState<ReadonlyMap<string, SessionStatus>>(new Map());
  useEffect(() => {
    let live = true;
    const closed = new Set<string>();
    void api()
      .invoke<SessionInfo[]>('session_list', {})
      .then((result) => {
        if (!live || !result.ok) return;
        const listed = result.value.filter((session) => !closed.has(session.id)).map((session) => [session.id, session.status] as const);
        setStatuses((current) => new Map([...listed, ...current]));
      });
    const stop = api().subscribe((event) => {
      if (event.type === 'session.status_changed') setStatuses((current) => new Map(current).set(event.session.id, event.session.status));
      else if (event.type === 'session.closed') {
        closed.add(event.sessionId);
        setStatuses((current) => {
          const next = new Map(current);
          next.delete(event.sessionId);
          return next;
        });
      }
    });
    return () => {
      live = false;
      stop();
    };
  }, []);
  return statuses;
}

/** Whether a login terminal of this profile runs: a session leaf in the setup folder that has not exited. The step leaf itself can lie in another folder. */
function useLoginSession(folderId: string | undefined): boolean {
  const { nodes } = useTreeNodes();
  const statuses = useSessionStatuses();
  return folderId !== undefined && newestLiveSession(nodes, folderId, statuses) !== undefined;
}

/** Whether the window's layout has a surface host that shows the node of "Open to the side" (the Pair layout has one). */
const hasSideHost = (view: LayoutViewState | undefined): boolean => Object.values(view?.layout?.instances ?? {}).some((instance) => (() => {
    const binding = instance.bindings?.['node'];
    return binding !== undefined && 'context' in binding && binding.context === 'node.secondary';
  })());

async function layoutShowsSide(): Promise<boolean> {
  const view = await api().invoke<LayoutViewState>('layout_get');
  return view.ok && hasSideHost(view.value);
}

/**
 * "Sign in" starts the login terminal beside this view (`setup_login_start`). The view holds no terminal: the main process
 * puts the session leaf next to it, checks the login by itself, and turns the step done.
 */
export function LoginStep({ step, folderId }: { readonly step: StepStatus; readonly folderId: string | undefined }) {
  const running = useLoginSession(folderId);
  const [beside, setBeside] = useState(true);
  useEffect(() => {
    let live = true;
    void layoutShowsSide().then((shown) => live && setBeside(shown));
    return () => {
      live = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  const permissionNote = <Hint data-testid="setup-permission-note">{PERMISSION_MODE_NOTE}</Hint>;
  if (step.state === 'done')
    return (
      <>
        <Notice tone="success">Signed in. You can close the terminal.</Notice>
        {permissionNote}
      </>
    );

  const start = async (): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    const result = await api().invoke<SetupLoginStartResult>('setup_login_start', {});
    setBusy(false);
    if (!result.ok) return setProblem(result.error.message);
    // A layout without a side host cannot show the terminal beside this view, so the terminal takes the main surface.
    if (!(await layoutShowsSide())) await openSurface(result.value.leafId);
    void refreshSetup();
  };

  return (
    <>
      {running ? (
        <Notice tone="info" role="status" data-testid="setup-login-running">
          {beside ? 'Sign in in the terminal next to this view.' : 'Sign in in the terminal "Claude login", which is in the tree beside this step.'} This step turns done by itself when the sign-in works.
        </Notice>
      ) : (
        <Hint>Sign in opens a terminal for this profile next to this view. Sign in there with your Claude account.</Hint>
      )}
      <div className="setup-actions">
        <Button variant={running ? 'secondary' : 'primary'} data-testid="setup-login-start" loading={busy} disabled={busy} focusableWhenDisabled onClick={() => void start()}>
          {busy ? 'Opening the terminal…' : running ? 'Show the terminal' : 'Sign in'}
        </Button>
      </div>
      {problem === undefined ? null : <Notice tone="danger">{problem}</Notice>}
      {permissionNote}
    </>
  );
}
