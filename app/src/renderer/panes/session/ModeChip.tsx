import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { launchesBashSandbox, type HookSettingsView } from '../../../core/hooks/hookSettingsView';
import type { PermissionOptions } from '../../../core/permissions/options';
import type { PermissionSettings } from '../../../core/permissions/types';
import { MODE_RANK, type PermissionMode, type ReportedMode, type SessionInfo } from '../../../core/session/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { Hint } from '../../ui/Hint';
import { Popover } from '../../ui/Popover';
import { ToolbarItem } from '../../ui/Toolbar';

interface Report {
  readonly reported: ReportedMode;
  readonly launchMode: PermissionMode;
}

const STYLE = {
  body: { display: 'flex', flexDirection: 'column', gap: 'var(--agide-space-2)', margin: 0 },
  line: { margin: 0 },
} satisfies Record<string, CSSProperties>;

const LOOPBACK_TEXT = { host: 'Loopback open to sandboxed commands', port: "Sandboxed commands can reach Agide's port on 127.0.0.1" } as const;

/**
 * The permission mode of the session in the session bar (0043 section 4.3): the mode of its launch, and the mode the
 * session reports over `http` when that differs. A looser report is never stored; the popover offers to keep it for the
 * next launch, a command of the user. The popover also names how the session's hooks reach the app.
 */
export function ModeChip({ sessionId }: { readonly sessionId: string }) {
  const [info, setInfo] = useState<SessionInfo | undefined>();
  const [report, setReport] = useState<Report | undefined>();
  const [hooks, setHooks] = useState<HookSettingsView | undefined>();
  const [permissions, setPermissions] = useState<PermissionSettings | undefined>();
  const [outcome, setOutcome] = useState<string | undefined>();

  const loadSession = useCallback(async () => {
    const result = await api().invoke<SessionInfo>('session_get', { sessionId });
    if (result.ok && result.value !== undefined && typeof result.value === 'object') setInfo(result.value);
  }, [sessionId]);

  useEffect(() => {
    void loadSession();
    void api()
      .invoke<HookSettingsView>('hooks_settings', {})
      .then((result) => result.ok && result.value !== undefined && setHooks(result.value))
      .catch(() => undefined);
    void api()
      .invoke<PermissionOptions>('permissions_options', {})
      .then((result) => result.ok && result.value !== undefined && setPermissions(result.value.settings))
      .catch(() => undefined);
    return api().subscribe((event) => {
      if (event.type === 'session.mode_reported' && event.sessionId === sessionId) {
        setReport({ reported: event.reported, launchMode: event.launchMode });
        void loadSession();
      } else if (event.type === 'session.status_changed' && event.session.id === sessionId) {
        // A resume starts a process that has not reported yet; any other status event leaves the report that `session_get` gave.
        const resumed = event.previous === 'exited';
        if (resumed) setReport(undefined);
        setInfo((previous) => (resumed || previous?.reportedMode === undefined ? event.session : { ...event.session, reportedMode: previous.reportedMode }));
      }
    });
  }, [loadSession, sessionId]);

  if (info === undefined) return null;
  const launch = report?.launchMode ?? info.permissionMode;
  const reported = report?.reported.mode ?? info.reportedMode?.mode;
  const differs = reported !== undefined && reported !== launch;
  const looser = reported !== undefined && MODE_RANK[reported] > MODE_RANK[launch];
  const sandboxed = hooks !== undefined && permissions !== undefined && launchesBashSandbox(hooks, permissions);
  const http = reported !== undefined || (hooks !== undefined && hooks.transport === 'http' && !(sandboxed && !hooks.bashSandboxLoopback));
  const noSource = hooks !== undefined && !http;
  const label = `Mode ${launch}${differs ? `, the session reports ${reported}` : ''}${noSource ? ', no mode source' : ''}`;

  const keep = async (mode: PermissionMode): Promise<void> => {
    const result = await api().invoke('session_set_mode', { sessionId, mode });
    setOutcome(result.ok ? `${mode} is kept for the next launch.` : result.error.message);
    void loadSession();
  };

  return (
    <Popover
      title="Permission mode"
      align="start"
      trigger={
        <ToolbarItem asChild>
          <Button variant="quiet" size="sm" aria-label={`${label}. Show the permission mode of this session`} data-testid="mode-chip">
            <Chip tone={differs ? 'warning' : 'info'} label={label} />
          </Button>
        </ToolbarItem>
      }
    >
      <div style={STYLE.body} data-testid="mode-popover">
        <p style={STYLE.line}>Launched with {launch}.</p>
        {reported !== undefined && <p style={STYLE.line}>The session reports {reported}.</p>}
        {reported !== undefined && !looser && reported !== launch && <Hint>Kept for the next launch, which is never looser than this one.</Hint>}
        {looser && reported !== 'bypassPermissions' && info.permissionMode !== reported && (
          <Button size="sm" onClick={() => void keep(reported)} data-testid="mode-keep">
            Keep for next launch
          </Button>
        )}
        {looser && reported === 'bypassPermissions' && <Hint>Agide does not keep bypassPermissions from a report.</Hint>}
        {outcome !== undefined && <Hint data-testid="mode-outcome">{outcome}</Hint>}
        <p style={STYLE.line} data-testid="mode-transport">
          {http ? 'Hooks reach Agide over http.' : 'Hooks reach Agide through files: no mode source, and no approvals from the inbox.'}
        </p>
        {http && sandboxed && hooks?.bashSandboxLoopback === true && <Hint data-testid="mode-loopback">{LOOPBACK_TEXT[hooks.loopbackForm]}</Hint>}
      </div>
    </Popover>
  );
}
