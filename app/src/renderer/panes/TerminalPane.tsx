import { terminalSize } from '../../core/session/TerminalOutputFilter';
import type { PermissionOptions } from '../../core/permissions/options';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState } from 'react';
import type { SessionInfo, SessionStatus } from '../../core/session/types';
import type { NodeId } from '../../core/tree/types';
import { api } from '../api';
import { currentTerminalOptions, followTheme } from '../theme/terminalOptions';
import { boundRepeats } from './boundRepeats';
import './TerminalPane.css';
import { currentOpening, KEEP_KEYBOARD, keyboardAtClick, keyboardAtOpening, keyboardForEvent, onNodeRevealed, openNode, takeKeyboard, type Keyboard } from './openNode';
import { AccessGrantsChip } from './session/AccessGrantsChip';
import { ModeChip } from './session/ModeChip';
import { SessionHeader } from './session/SessionHeader';
import { TrustBanner } from './session/TrustBanner';
import { sessionStatusKind } from './sessionStatus';
import { SummarizeSessionButton } from './tree/SessionSummaryMark';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { Chip } from '../ui/Chip';
import { Notice } from '../ui/Notice';
import { STATUS_ICONS, STATUS_TONES, SURFACE_ICONS } from '../ui/icons';
import { Toolbar, ToolbarItem } from '../ui/Toolbar';
import { AssistantLeafHeader } from './assistant/AssistantLeafHeader';

interface TerminalPaneProps {
  readonly sessionId?: string | undefined;
  /** The tree node that the pane shows. */
  readonly nodeId?: NodeId | undefined;
}

/** Terminal of one Claude session, or a placeholder when none is selected. */
export function TerminalPane({ sessionId, nodeId }: TerminalPaneProps) {
  if (!sessionId) return <EmptyState icon={SURFACE_ICONS.session.icon} title="No session selected" />;
  return <SessionTerminal key={sessionId} sessionId={sessionId} nodeId={nodeId} />;
}

type View = { kind: 'loading' } | { kind: 'missing' } | { kind: 'ready'; status: SessionStatus };

function SessionTerminal({ sessionId, nodeId }: { sessionId: string; nodeId: NodeId | undefined }) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const [resumeError, setResumeError] = useState<string>();
  const [unsentPrompt, setUnsentPrompt] = useState<{ text: string; reason: string }>();
  const [resuming, setResuming] = useState(false);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [keyboard] = useState(() => keyboardAtOpening(nodeId));

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const term = new Terminal({
      ...currentTerminalOptions(true),
      fontSize: 13,
      scrollback: 5000,
      allowProposedApi: false,
    });
    boundRepeats(term);
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    terminal.current = term;
    const stopTheme = followTheme(term, true);

    let live = true;
    let openingKeyboard = keyboard;
    // Output that arrives before the snapshot is part of the snapshot: events and the snapshot reply travel
    // the same channel in order, so everything received before the reply was emitted before the snapshot was taken.
    let replayed = false;
    let canFocus = false;

    const sendSize = () => {
      void api().invoke('session_resize', { sessionId, cols: term.cols, rows: term.rows });
    };
    const refit = () => {
      if (element.clientWidth === 0 || element.clientHeight === 0) return;
      const size = fit.proposeDimensions();
      if (size) {
        const bounded = terminalSize(size.cols, size.rows);
        term.resize(bounded.cols, bounded.rows);
      }
    };

    const input = term.onData((data) => {
      void api().invoke('session_write', { sessionId, data });
    });
    const resized = term.onResize(sendSize);
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refit);
    });
    observer.observe(element);

    let focusFrame = 0;
    const focusOpened = (id: NodeId, before: Keyboard): void => {
      if (id !== nodeId) return;
      cancelAnimationFrame(focusFrame);
      const ticket = currentOpening();
      focusFrame = requestAnimationFrame(() => { if (ticket === currentOpening() && live && canFocus && element.clientWidth > 0 && element.clientHeight > 0) takeKeyboard(before, () => term.focus()); });
    };
    const stopOpen = onNodeRevealed(focusOpened);
    const unsubscribe = api().subscribe((event) => {
      if (event.type === 'ui.focus_node') {
        if (event.nodeId !== nodeId) return;
        const before = keyboardForEvent(event);
        // A pane that opened without the keyboard takes it at the next opening; a pane that had it takes it again only for the user.
        const waiting = openingKeyboard === KEEP_KEYBOARD;
        if (waiting) openingKeyboard = before;
        if (!event.userRequested && waiting && canFocus) takeKeyboard(before, () => term.focus());
      } else if (event.type === 'session.output' && event.sessionId === sessionId) {
        if (replayed) term.write(event.data);
      } else if (event.type === 'session.status_changed' && event.session.id === sessionId) {
        setView({ kind: 'ready', status: event.session.status });
        setResumeError(undefined);
        if (event.previous === 'exited') sendSize();
      } else if (event.type === 'session.text_failed' && event.sessionId === sessionId) {
        setUnsentPrompt({ text: event.text, reason: event.reason });
      } else if (event.type === 'session.text_submitted' && event.sessionId === sessionId) {
        setUnsentPrompt((unsent) => (unsent?.text === event.text ? undefined : unsent));
      } else if (event.type === 'session.closed' && event.sessionId === sessionId) {
        canFocus = false;
        setView({ kind: 'missing' });
      }
    });

    void api()
      .invoke<{ session: SessionInfo | undefined; data: string }>('session_read_output', { sessionId })
      .then((result) => {
        if (!live) return;
        replayed = true;
        if (!result.ok || !result.value.session) {
          setView({ kind: 'missing' });
          return;
        }
        term.write(result.value.data);
        setView({ kind: 'ready', status: result.value.session.status });
        refit();
        if (result.value.session.status !== 'exited') sendSize();
        canFocus = true;
        takeKeyboard(openingKeyboard, () => term.focus());
      });

    return () => {
      live = false;
      stopOpen();
      cancelAnimationFrame(focusFrame);
      cancelAnimationFrame(frame);
      stopTheme();
      observer.disconnect();
      unsubscribe();
      input.dispose();
      resized.dispose();
      term.dispose();
      terminal.current = null;
    };
  }, [sessionId, nodeId, keyboard]);

  const resume = async (useDefault = false) => {
    const keyboardAtResume = keyboardAtClick();
    setResuming(true);
    setResumeError(undefined);
    setUnsentPrompt(undefined);
    try {
      if (useDefault) {
        const options = await api().invoke<PermissionOptions>('permissions_options', {});
        if (!options.ok) throw new Error(options.error.message);
        const changed = await api().invoke('session_set_mode', { sessionId, mode: options.value.settings.defaultMode });
        if (!changed.ok) throw new Error(changed.error.message);
      }
      terminal.current?.write('\r\n');
      const result = await api().invoke<{ leafId?: string }>('session_resume', { sessionId });
      // The status events of a failed launch come before this reply.
      if (!result.ok) throw new Error(result.error.message);
      const leafId = result.value?.leafId;
      if (leafId !== undefined) void openNode(leafId, keyboardAtResume);
    } catch (error) {
      setResumeError(error instanceof Error ? error.message : String(error));
    } finally {
      setResuming(false);
    }
  };

  const kind = sessionStatusKind(view.kind === 'ready' ? view.status : view.kind === 'missing' ? 'closed' : 'loading');
  return (
    <div className="terminal-pane" data-testid="terminal-pane" onClick={() => terminal.current?.focus()}>
      <SessionHeader sessionId={sessionId} />
      <AssistantLeafHeader sessionId={sessionId} nodeId={nodeId} />
      <TrustBanner sessionId={sessionId} />
      <Toolbar className="terminal-bar" aria-label="Session">
        <Chip
          tone={STATUS_TONES[kind]}
          icon={STATUS_ICONS[kind].icon}
          spin={kind === 'busy'}
          label={view.kind === 'ready' ? view.status : view.kind === 'missing' ? 'session not found' : 'loading'}
          data-testid="terminal-status"
          data-status={view.kind === 'ready' ? view.status : view.kind}
        />
        {view.kind === 'ready' && <ModeChip sessionId={sessionId} />}
        <AccessGrantsChip sessionId={sessionId} />
        {view.kind === 'ready' && view.status === 'exited' && (
          <ToolbarItem asChild>
            <Button variant="quiet" size="sm" disabled={resuming} onClick={() => void resume()}>
              Resume
            </Button>
          </ToolbarItem>
        )}
        {view.kind === 'ready' && <SummarizeSessionButton sessionId={sessionId} />}
      </Toolbar>
      {resumeError && (
        <Notice tone="danger" data-testid="terminal-resume-problem">
          {resumeError}
          {resumeError.includes('Use profile default and resume') && <Button disabled={resuming} onClick={() => void resume(true)}>Use profile default and resume</Button>}
        </Notice>
      )}
      {unsentPrompt && <Notice tone="danger">{unsentPrompt.reason}</Notice>}
      <div className="terminal-host" ref={host} data-testid="terminal-host" />
    </div>
  );
}
