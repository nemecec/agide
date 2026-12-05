import { useEffect, useState } from 'react';
import { MAX_SCAN_INTERVAL_MINUTES } from '../../../../core/browser/extensions/schemas';
import { Hint } from '../../../ui/Hint';
import { Switch } from '../../../ui/Switch';
import { TextField } from '../../../ui/Field';
import type { MonitorSettings as Settings } from './useExtensionsState';

export interface MonitorSettingsProps {
  readonly monitor: Settings;
  /** Saves the settings it names and keeps the others; answers whether it worked. Each control names only its own setting. */
  readonly onChange: (change: Partial<Settings>) => Promise<boolean>;
}

/** The minutes typed, or `undefined` for a text that is not a whole number from 0 to the bound. */
export function parseMinutes(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d{1,4}$/.test(trimmed)) return undefined;
  const minutes = Number(trimmed);
  return minutes <= MAX_SCAN_INTERVAL_MINUTES ? minutes : undefined;
}

/** How Agide looks for newer versions in the Chrome and Ardia profiles: a scan at start, and a scan every so many minutes while it runs. */
export function MonitorSettings({ monitor, onChange }: MonitorSettingsProps) {
  const [text, setText] = useState(String(monitor.scanIntervalMinutes));
  useEffect(() => setText(String(monitor.scanIntervalMinutes)), [monitor.scanIntervalMinutes]);
  const minutes = parseMinutes(text);

  const saveMinutes = (): void => {
    if (minutes === undefined || minutes === monitor.scanIntervalMinutes) return;
    void onChange({ scanIntervalMinutes: minutes });
  };

  return (
    <div className="extension-monitor" role="group" aria-label="Newer versions" data-testid="extensions-monitor">
      <h4>Newer versions</h4>
      <Hint>Agide reads only the names of the version folders in your Chrome and Ardia profiles and the names of the profiles.</Hint>
      <Switch checked={monitor.scanBrowsersAtStart} onCheckedChange={(on) => void onChange({ scanBrowsersAtStart: on })} label="Look in Chrome and Ardia when Agide starts" data-testid="extensions-monitor-start" />
      <TextField
        label="Minutes between checks while Agide runs"
        help={`0 turns the checks off. At most ${MAX_SCAN_INTERVAL_MINUTES}.`}
        error={minutes === undefined ? `Type a whole number from 0 to ${MAX_SCAN_INTERVAL_MINUTES}.` : undefined}
        inputMode="numeric"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={saveMinutes}
        onKeyDown={(event) => {
          if (event.key === 'Enter') saveMinutes();
        }}
        data-testid="extensions-monitor-minutes"
      />
    </div>
  );
}
