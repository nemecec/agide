import { useEffect, useState } from 'react';
import type { AssistantModel } from '../../../core/assistant/types';
import { openDialog } from '../../dialogs/dialogStore';
import { Button } from '../../ui/Button';
import { Field } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { Select } from '../../ui/Select';
import { Switch } from '../../ui/Switch';
import { openActivityPane } from '../assistant/openActivityPane';
import { AssistantProblem } from '../assistant/AssistantProblem';
import { callAssistant, refreshAssistant, useAssistant } from '../assistant/assistantStore';
import { statusText, UNREADABLE_TEXT, NOT_OFFERED_TEXT } from '../assistant/assistantText';
import { AssistantWakeSettings } from './AssistantWakeSettings';
import './settings.css';

/** `onClose` closes the settings that hold the section. */
export function AssistantSection({ onClose }: { readonly onClose: () => void }) {
  const { view, problem: readProblem } = useAssistant();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  useEffect(() => { void refreshAssistant(); }, []);
  const settings = view?.state.settings;
  const [estimate, setEstimate] = useState('');
  useEffect(() => setEstimate(String(settings?.readers.dailyUsd ?? '')), [settings?.readers.dailyUsd]);
  function saveEstimate() {
    if (!settings) return;
    const value = Number(estimate);
    if (estimate.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 1000) {
      if (value !== settings.readers.dailyUsd) void change('assistant_settings_set', { ...settings, readers: { ...settings.readers, dailyUsd: value } });
    } else setEstimate(String(settings.readers.dailyUsd));
  }
  async function change(command: string, input: Record<string, unknown> = {}) {
    setBusy(true);
    setProblem(undefined);
    const result = await callAssistant(command, input);
    if (!result.ok) setProblem(result.message);
    setBusy(false);
    return result.ok;
  }
  function modelChange(model: AssistantModel) {
    if (settings) void change('assistant_settings_set', { ...settings, model });
  }
  return <section className="settings-section" data-testid="settings-assistant">
    <h3>Personal assistant</h3>
    <Switch data-testid="assistant-switch" label="Turn on the personal assistant" checked={view?.state.enabled ?? false} disabled={!view || busy || (!view.state.enabled && (!view.offered || view.status === 'blocked'))}
      onCheckedChange={enabled => void change(enabled ? 'assistant_enable' : 'assistant_disable')} />
    <Hint>The assistant is a Claude session in its own folder at the top of the tree. It reads the tree, the inbox without the texts of agents and pages, and your Preferences note. It sees a title only when you, the app or the assistant wrote it.</Hint>
    {view && <>{!view.offered && <Hint>{NOT_OFFERED_TEXT}</Hint>}{!view.offered && view.status !== 'blocked' ? null : ['off', 'starting', 'ready'].includes(view.status) ? <p role="status" data-testid="assistant-status">{statusText(view)}</p> : <AssistantProblem view={view} onStepShown={onClose} />}
      {view.unreadable && <Notice tone="warning">{UNREADABLE_TEXT}</Notice>}</>}
    <Field label="Model" help="The assistant takes another model at its next start.">{control => <Select {...control} value={settings?.model ?? 'sonnet'} disabled={!settings || busy}
      options={['haiku', 'sonnet', 'opus'].map(value => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }))} onValueChange={value => modelChange(value as AssistantModel)} />}</Field>
    <Field label="Model of the readers">{control => <Select {...control} value={settings?.readers.model ?? 'haiku'} disabled={!settings || busy}
      options={['haiku', 'sonnet', 'opus'].map(value => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }))}
      onValueChange={value => { if (settings) void change('assistant_settings_set', { ...settings, readers: { ...settings.readers, model: value as AssistantModel } }); }} />}</Field>
    <Field label="Daily estimate of the readers, in US dollars">{control => <input {...control} type="number" min="0" max="1000" step="0.01" value={estimate} disabled={!settings || busy}
      onChange={event => setEstimate(event.target.value)} onBlur={saveEstimate} onKeyDown={event => { if (event.key === 'Enter') saveEstimate(); }} />}</Field>
    <Hint>A reader is one short run without tools. No reader starts above the daily estimate. Zero turns readers off, including those that wait. A larger model can reach the budget of one run on a long text.</Hint>
    <AssistantWakeSettings settings={settings} today={view?.today} disabled={!settings || busy} onChange={next => change('assistant_settings_set', { ...next })} />
    <div className="settings-actions"><Button onClick={() => void openActivityPane().then((message) => (message === undefined ? onClose() : setProblem(message)))}>Activity</Button><Button onClick={() => openDialog({ kind: 'assistant-titles' })}>Titles the assistant may read…</Button>
      {view?.state.folderId !== undefined && <Button variant="danger-quiet" onClick={() => openDialog({ kind: 'assistant-remove' })}>Turn off and remove…</Button>}</div>
    {(problem ?? readProblem) && <Notice tone="danger">{problem ?? readProblem}</Notice>}
  </section>;
}
