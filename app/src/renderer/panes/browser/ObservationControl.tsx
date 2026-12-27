import { useEffect, useState } from 'react';
import type { ObservationLogEntry } from '../../../core/browser/types';
import type { ObserveMode } from '../../../core/surfaces/types';
import { api } from '../../api';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { Popover } from '../../ui/Popover';
import { RadioGroup, RadioItem } from '../../ui/RadioGroup';
import { MODE_LABEL } from './model';
import { ObservationIndicator } from './ObservationIndicator';

const MODES: readonly ObserveMode[] = ['off', 'on-demand', 'live'];

const MODE_HELP: Readonly<Record<ObserveMode, string>> = {
  off: 'Agents cannot read this tab.',
  'on-demand': 'An agent reads the page only when it asks, and each read is logged.',
  live: 'Agents see the page as it changes, without asking each time.',
};

/** The access log of the tab: its entries, why it could not be read, or undefined until the first answer. */
type AccessLog = { readonly entries: readonly ObservationLogEntry[] } | { readonly problem: string } | undefined;

/** The indicator of a tab as a button; it opens the switch and the tab's recent access log entries, which follow each access. */
export function ObservationControl({ leafId, mode, reading, forcedOff }: { readonly leafId: string; readonly mode: ObserveMode; readonly reading: boolean; readonly forcedOff: boolean }) {
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState<AccessLog>();
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    if (!open) return;
    let newest = 0;
    const read = (): void => {
      const own = (newest += 1);
      void api()
        .invoke<{ entries: ObservationLogEntry[] }>('browser_access_log', { nodeId: leafId, limit: 8 })
        .then((result) => {
          if (own === newest) setLog(result.ok ? { entries: result.value.entries } : { problem: result.error.message });
        });
    };
    setLog(undefined);
    setProblem(undefined);
    read();
    const stop = api().subscribe((event) => {
      if (event.type === 'browser.accessed' && event.entry.nodeId === leafId) read();
    });
    return () => {
      newest += 1;
      stop();
    };
  }, [open, leafId]);

  const choose = (next: string): void => {
    setProblem(undefined);
    void api()
      .invoke('ui_set_observation', { nodeId: leafId, mode: next })
      .then((result) => {
        if (!result.ok) setProblem(result.error.message);
      });
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      title="Observation"
      className="observation-popover"
      trigger={
        <button type="button" className="observation-button" data-testid="observation-button" aria-label="What agents may observe in this tab" title="What agents may observe in this tab">
          <ObservationIndicator mode={mode} reading={reading} />
        </button>
      }
    >
      <div data-testid="observation-popover">
        <RadioGroup aria-label="Observation mode" value={mode} onValueChange={choose}>
          {MODES.map((candidate) => (
            <div key={candidate} className="observation-option">
              <RadioItem value={candidate} disabled={forcedOff} label={<strong>{MODE_LABEL[candidate]}</strong>} />
              <Hint className="observation-help">{MODE_HELP[candidate]}</Hint>
            </div>
          ))}
        </RadioGroup>
        {forcedOff && <Hint className="observation-blocked">A blocked address keeps observation off.</Hint>}
        {problem !== undefined && <Notice tone="danger">{problem}</Notice>}
        <ul className="observation-log" aria-label="Recent access">
          {log === undefined ? (
            <li>Loading.</li>
          ) : 'problem' in log ? (
            <li>The access log could not be read: {log.problem}</li>
          ) : log.entries.length === 0 ? (
            <li>No agent has read this tab.</li>
          ) : (
            log.entries.map((entry) => (
              <li key={entry.id}>
                <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString()}</time> {entry.kind} {entry.outcome}
              </li>
            ))
          )}
        </ul>
      </div>
    </Popover>
  );
}
