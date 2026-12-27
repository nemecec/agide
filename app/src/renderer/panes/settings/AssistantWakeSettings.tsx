import { useEffect, useRef, useState } from 'react';
import type { AssistantSettings, AssistantStateView } from '../../../core/assistant/types';
import { Checkbox } from '../../ui/Checkbox';
import { Field } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Switch } from '../../ui/Switch';

type WakeKind = AssistantSettings['wake']['facts'][number];
const choices: readonly [WakeKind, string][] = [
  ['session_ended', 'A session ended'],
  ['session_waiting', 'A session has waited for you for ten minutes'],
  ['task_started', 'A task started'],
  ['swarm_changed', 'A swarm changed its state'],
  ['review_ready', 'A review waits for you'],
];

type SaveResult = void | boolean | Promise<void | boolean>;

function useSavedText(value: string) {
  const [text, setText] = useState(value);
  const stored = useRef(value);
  const edits = useRef(0);
  const saving = useRef(0);
  useEffect(() => {
    stored.current = value;
    if (edits.current === saving.current) setText(value);
  }, [value]);
  function edit(next: string) {
    edits.current += 1;
    setText(next);
  }
  async function save(send: () => SaveResult) {
    const revision = edits.current;
    saving.current = revision;
    const accepted = await send();
    if (accepted === false && edits.current === revision) setText(stored.current);
  }
  function reset() {
    saving.current = edits.current;
    setText(value);
  }
  return { text, edit, reset, save };
}

function NumberField({ label, testId, value, min, max, whole = false, disabled, onSave }: {
  label: string; testId: string; value: number | undefined; min: number; max: number; whole?: boolean;
  disabled: boolean; onSave(value: number): SaveResult;
}) {
  const draft = useSavedText(String(value ?? ''));
  const { text } = draft;
  function save() {
    if (disabled) return;
    const next = Number(text);
    const valid = text.trim() !== '' && Number.isFinite(next) && next >= min && next <= max && (!whole || Number.isInteger(next));
    if (valid && next !== value) void draft.save(() => onSave(next));
    else draft.reset();
  }
  return <Field label={label}>{control => <input {...control} data-testid={testId} type="number" min={min} max={max} step={whole ? 1 : 0.01}
    value={text} disabled={disabled} onChange={event => draft.edit(event.target.value)} onBlur={save}
    onKeyDown={event => { if (event.key === 'Enter') save(); }} />}</Field>;
}

function TimeField({ label, testId, value, other, disabled, onSave }: {
  label: string; testId: string; value: string; other: string; disabled: boolean; onSave(value: string): SaveResult;
}) {
  const draft = useSavedText(value);
  const { text } = draft;
  return <Field label={label}>{control => <input {...control} data-testid={testId} type="time" value={text} disabled={disabled}
    onChange={event => draft.edit(event.target.value)} onBlur={() => {
      if (disabled) return;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text) || text === other || text === value) draft.reset();
      else void draft.save(() => onSave(text));
    }} />}</Field>;
}

export function AssistantWakeSettings({ settings, today, disabled, onChange }: {
  settings: AssistantSettings | undefined; today: AssistantStateView['today']; disabled: boolean; onChange(settings: AssistantSettings): SaveResult;
}) {
  const inactive = disabled || !settings;
  const quiet = settings?.wake.quiet;
  function wake(next: AssistantSettings['wake']) {
    if (settings && !inactive) return onChange({ ...settings, wake: next });
  }
  function fact(kind: WakeKind, checked: boolean) {
    if (!settings) return;
    wake({ ...settings.wake, facts: checked ? [...settings.wake.facts, kind] : settings.wake.facts.filter(value => value !== kind) });
  }
  return <>
    <NumberField label="Daily estimate of the assistant, in US dollars" testId="assistant-daily" value={settings?.dailyUsd} min={0} max={1000} disabled={inactive}
      onSave={dailyUsd => { if (settings) return onChange({ ...settings, dailyUsd }); }} />
    <Hint>Above this estimate events start no turn of the assistant, and no reader starts, also none that waits. You can still ask the assistant. The figure is an estimate.</Hint>
    {today && <p data-testid="assistant-today">Today: about ${today.costUsd.toFixed(2)}, {today.wakes} turns started by events.{today.incomplete && ' A session gave no cost figure, so the estimate is incomplete.'}</p>}
    <fieldset className="assistant-wake-facts" disabled={inactive}>
      <legend>Events that start a turn of the assistant</legend>
      {choices.map(([kind, label]) => <Checkbox key={kind} data-testid={`assistant-wake-${kind}`} label={label} disabled={inactive}
        checked={settings?.wake.facts.includes(kind) ?? false} onCheckedChange={checked => fact(kind, checked)} />)}
    </fieldset>
    <Hint>With none chosen, the assistant runs only when you ask it. The app types one fixed line into its terminal while it waits at an empty prompt. After a key or a click in that terminal the line waits until you have sent a prompt there; Enter pressed in a menu, in a list or while the assistant works makes it wait one prompt more. After a turn that failed or that you stopped, it waits until a turn has ended in the ordinary way.</Hint>
    <NumberField label="Minutes between two such turns" testId="assistant-wake-minutes" value={settings?.wake.minutes} min={5} max={240} whole disabled={inactive}
      onSave={minutes => { if (settings) return wake({ ...settings.wake, minutes }); }} />
    <NumberField label="Such turns in a day" testId="assistant-wake-per-day" value={settings?.wake.perDay} min={1} max={96} whole disabled={inactive}
      onSave={perDay => { if (settings) return wake({ ...settings.wake, perDay }); }} />
    <Switch label="Quiet hours" data-testid="assistant-quiet" checked={quiet !== undefined} disabled={inactive} onCheckedChange={checked => {
      if (!settings) return;
      const { quiet: omitted, ...rest } = settings.wake;
      wake(checked ? { ...rest, quiet: { from: '22:00', to: '08:00' } } : rest);
    }} />
    {quiet && <div className="assistant-quiet-times">
      <TimeField label="From" testId="assistant-quiet-from" value={quiet.from} other={quiet.to} disabled={inactive}
        onSave={from => { if (settings) return wake({ ...settings.wake, quiet: { ...quiet, from } }); }} />
      <TimeField label="To" testId="assistant-quiet-to" value={quiet.to} other={quiet.from} disabled={inactive}
        onSave={to => { if (settings) return wake({ ...settings.wake, quiet: { ...quiet, to } }); }} />
    </div>}
  </>;
}
