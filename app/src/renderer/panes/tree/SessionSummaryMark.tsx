import { useCallback, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import type { SessionSummaryView } from '../../../core/summary/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Hint } from '../../ui/Hint';
import { IconButton } from '../../ui/IconButton';
import { INBOX_KIND_ICONS, STATUS_ICONS } from '../../ui/icons';
import { Popover } from '../../ui/Popover';
import { Tooltip } from '../../ui/Tooltip';
import { ToolbarItem } from '../../ui/Toolbar';
import { plainText } from '../review/plainText';
import { useNow } from '../tasks/TaskRow';
import './SessionSummaryMark.css';
import { summaryByline } from './summaryAge';
import { startSummary, useSummaryRun } from './summaryRuns';

type ButtonProps = Omit<ComponentProps<typeof IconButton>, 'label' | 'icon' | 'size' | 'tooltip' | 'className'>;

interface MarkButtonProps extends ButtonProps {
  readonly label: string;
  readonly tip: { readonly text: string | undefined; readonly meta: ReactNode };
  readonly running: boolean;
  readonly stale: boolean;
}

const CLOCK_MS = 30_000;

/** The age and the model, with the age read again while it shows. The tooltip and the popover mount it when they open, so a closed mark has no timer. */
function Byline({ view }: { readonly view: SessionSummaryView }) {
  return <>{plainText(summaryByline(view, useNow(CLOCK_MS)))}</>;
}

/** The glyph on the row: a quiet icon button that a popover can open and a tooltip describes. The popover hands its trigger props to this component, which passes them on to the button. */
function MarkButton({ label, tip, running, stale, ...rest }: MarkButtonProps) {
  return (
    <Tooltip
      side="right"
      content={
        <>
          {tip.text === undefined ? null : <span className="session-summary-tip-text">{tip.text}</span>}
          {tip.meta === undefined ? null : <span className="session-summary-tip-meta">{tip.meta}</span>}
        </>
      }
    >
      <IconButton
        {...rest}
        tooltip={false}
        size="sm"
        label={label}
        icon={running ? STATUS_ICONS.busy.icon : INBOX_KIND_ICONS.status.icon}
        className="session-summary-button"
        data-running={running}
        data-stale={stale}
        data-testid="session-summary-button"
      />
    </Tooltip>
  );
}

/**
 * The mark after a session leaf's title with the summary of the session (0043 section 4.7). With a summary it is a quiet
 * glyph: a tooltip shows the text and "<age>, by <model>", a click opens a popover with the text, the time and Refresh. A
 * stale summary draws the glyph in the tertiary text colour and says "out of date". A run in progress spins the glyph. The
 * reason of a refused or failed run shows in the popover. A session without a summary and without a run to show draws
 * nothing. The text is model text: only React text nodes show it.
 */
export function SessionSummaryMark({ sessionId }: { readonly sessionId: string }) {
  const [view, setView] = useState<SessionSummaryView | null>(null);
  const run = useSummaryRun(sessionId);

  const load = useCallback(async () => {
    const result = await api().invoke<SessionSummaryView | null>('session_summary_get', { sessionId });
    if (result.ok) setView(result.value);
  }, [sessionId]);

  useEffect(() => {
    void load();
    return api().subscribe((event) => {
      if (event.type === 'session.summary_changed' && event.sessionId === sessionId) void load();
      else if (event.type === 'session.hook' && event.sessionId === sessionId && event.hookEvent === 'Stop') void load();
    });
  }, [load, sessionId]);

  if (view === null && !run.running && run.reason === undefined) return null;
  const text = view === null ? undefined : plainText(view.summary);
  const meta = view === null ? undefined : <Byline view={view} />;
  const tip = { text: text ?? (run.running ? 'Summarizing the session' : undefined), meta: text === undefined ? run.reason : meta };
  const stale = view?.stale === true;
  return (
    // The row selects and drags on a press; the mark and its popover are not part of that.
    <span className="session-summary" data-testid="session-summary" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      <Popover
        title="Summary of this session"
        align="start"
        className="session-summary-popover"
        trigger={<MarkButton label={run.running ? 'Summarizing the session' : 'Session summary'} tip={tip} running={run.running} stale={stale} />}
      >
        {text === undefined ? null : (
          <p className="session-summary-text" data-testid="session-summary-text">
            {text}
          </p>
        )}
        {view === null ? null : (
          <Hint data-testid="session-summary-time">
            <time dateTime={view.generatedAt}>
              <Byline view={view} />
            </time>
          </Hint>
        )}
        {run.reason === undefined ? null : (
          <Hint role="alert" className="session-summary-reason" data-testid="session-summary-reason">
            {run.reason}
          </Hint>
        )}
        <Button variant="quiet" size="sm" disabled={run.running} onClick={() => void startSummary(sessionId)} data-testid="session-summary-refresh">
          {run.running ? 'Summarizing…' : view === null ? 'Summarize' : 'Refresh'}
        </Button>
      </Popover>
    </span>
  );
}

/** "Summarize" in the session header of the terminal pane (0043 section 4.7): the same action as the tree's menu and the popover. A run that is going on disables it. */
export function SummarizeSessionButton({ sessionId }: { readonly sessionId: string }) {
  const run = useSummaryRun(sessionId);
  return (
    <ToolbarItem asChild>
      <Button variant="quiet" size="sm" disabled={run.running} onClick={() => void startSummary(sessionId)} data-testid="summarize-session">
        {run.running ? 'Summarizing…' : 'Summarize'}
      </Button>
    </ToolbarItem>
  );
}
