import { useCallback, useEffect, useRef, useState } from 'react';
import type { QuickbarSettings } from '../../../core/quickbar/types';
import { api } from '../../api';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { Switch } from '../../ui/Switch';
import './settings.css';

/**
 * The quick command bar's setting (0053 section 6.5): whether free text goes to Claude Haiku when Enter is pressed. The setting
 * is off while the answer is unknown, so the switch never shows model help on for a profile whose file the app cannot read.
 */
export function QuickbarSection() {
  const [settings, setSettings] = useState<QuickbarSettings | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  /** Counts the reads and the writes; the newest of them says what the switch shows. */
  const calls = useRef(0);
  const load = useCallback(() => {
    const own = (calls.current += 1);
    void api()
      .invoke<QuickbarSettings>('quickbar_settings_get')
      .then((result) => {
        if (own !== calls.current) return;
        if (!result.ok) setProblem(result.error.message);
        else if (typeof result.value?.modelHelp === 'boolean') setSettings(result.value);
      });
  }, []);
  useEffect(() => {
    load();
    return api().subscribe((event) => {
      if (event.type === 'quickbar.settings_changed') load();
    });
  }, [load]);

  const change = (modelHelp: boolean): void => {
    const own = (calls.current += 1);
    setProblem(undefined);
    void api()
      .invoke<QuickbarSettings>('quickbar_settings_set', { modelHelp })
      .then((result) => {
        if (!result.ok) {
          setProblem(result.error.message);
          load();
        } else if (own === calls.current && typeof result.value?.modelHelp === 'boolean') setSettings(result.value);
      });
  };

  return (
    <section className="settings-section" data-testid="settings-quickbar">
      <h3>Quick command bar</h3>
      <Switch
        data-testid="quickbar-model-help"
        label="Use Claude Haiku for free text in the quick bar (Cmd+T)"
        checked={settings?.modelHelp ?? false}
        disabled={settings === undefined}
        onCheckedChange={change}
      />
      <Hint>
        Pull request links, Jira keys and command names are answered in the app and never leave it. Other text goes to Claude Haiku on this profile&apos;s Claude login when you press Enter, together with the names and descriptions of the commands the bar may run.
        Nothing else is sent: no tree titles, no page addresses, no file content. The text can hold whatever you pasted, so keep secrets out of it. Nothing is sent while you type.
        If the app cannot read this profile&apos;s quick bar settings file, model help is off.
      </Hint>
      {problem ? <Notice tone="danger">{problem}</Notice> : null}
    </section>
  );
}
