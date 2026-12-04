import type { Unsubscribe } from '../../events/EventBus';
import type { PermissionMode, ReportedMode, SessionEvent, SessionId, SessionInfo, SessionService } from '../../session/types';
import type { HookEndpoint } from '../types';
import { decideMode, reportedModeOf } from './modeRule';

export type ModeReportedEvent = Extract<SessionEvent, { type: 'session.mode_reported' }>;

export interface SessionModeSourceOptions {
  /** The hook endpoint: only its authenticated `http` requests are a source; payload files of `inbox-dir` never are. */
  readonly endpoint: Pick<HookEndpoint, 'subscribe'>;
  readonly sessions: Pick<SessionService, 'get' | 'setPermissionMode' | 'subscribe'>;
  /** Puts the report on the app bus (`session.mode_reported`), for the mode chip and the bypass alert. */
  readonly emit: (event: ModeReportedEvent) => void;
  readonly now?: () => Date;
}

/**
 * The mode source of 0043 section 4.3. A session reports its mode in the payloads of its `http` hooks; a report at
 * or below the rank of the mode the current process was launched with becomes the stored mode of the next launch, a
 * looser one is shown and never stored. The report goes on the bus when it changes.
 */
export class SessionModeSource {
  /** The mode each session's current process was launched with. */
  private readonly launchModes = new Map<SessionId, PermissionMode>();
  private readonly reports = new Map<SessionId, ReportedMode>();
  private readonly offs: Unsubscribe[];
  private readonly now: () => Date;

  constructor(private readonly options: SessionModeSourceOptions) {
    this.now = options.now ?? (() => new Date());
    this.offs = [
      options.sessions.subscribe((event) => this.onSession(event)),
      options.endpoint.subscribe((request) => {
        const mode = reportedModeOf(request.payload);
        if (mode !== undefined) this.report(request.sessionId, mode);
      }),
    ];
  }

  /** The mode the current process of the session was launched with. */
  launchMode(sessionId: SessionId): PermissionMode | undefined {
    const known = this.launchModes.get(sessionId);
    if (known !== undefined) return known;
    // A process launched before this source existed: its stored mode is the launch mode until it ends, so a stored report does not move it.
    const stored = this.options.sessions.get(sessionId)?.permissionMode;
    if (stored !== undefined) this.launchModes.set(sessionId, stored);
    return stored;
  }

  /** The latest mode the session reported over `http` in its current process. */
  reported(sessionId: SessionId): ReportedMode | undefined {
    return this.reports.get(sessionId);
  }

  /** The session with `reportedMode` filled from the current process's latest report, as `session_get` returns it. */
  withReport(info: SessionInfo): SessionInfo {
    const reportedMode = this.reports.get(info.id);
    return reportedMode === undefined ? info : { ...info, reportedMode };
  }

  dispose(): void {
    for (const off of this.offs) off();
  }

  private onSession(event: SessionEvent): void {
    if (event.type === 'session.created') this.launched(event.session.id, event.session.permissionMode);
    else if (event.type === 'session.status_changed' && event.previous === 'exited') this.launched(event.session.id, event.session.permissionMode);
    else if (event.type === 'session.closed') {
      this.launchModes.delete(event.sessionId);
      this.reports.delete(event.sessionId);
    }
  }

  private launched(sessionId: SessionId, mode: PermissionMode): void {
    this.launchModes.set(sessionId, mode);
    this.reports.delete(sessionId);
  }

  private report(sessionId: SessionId, mode: PermissionMode): void {
    const launchMode = this.launchMode(sessionId);
    if (launchMode === undefined) return;
    const decision = decideMode(mode, launchMode);
    if (decision.store && this.options.sessions.get(sessionId)?.permissionMode !== mode) this.options.sessions.setPermissionMode(sessionId, mode);
    if (this.reports.get(sessionId)?.mode === mode) return;
    const reported: ReportedMode = { mode, at: this.now().toISOString(), transport: 'http' };
    this.reports.set(sessionId, reported);
    this.options.emit({ type: 'session.mode_reported', sessionId, reported, launchMode });
  }
}
