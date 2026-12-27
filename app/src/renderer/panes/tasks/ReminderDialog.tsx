import { useMemo, useState, type FormEvent } from 'react';
import type { Schedule } from '../../../core/inbox/types';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Field, TextArea, TextField } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { RadioGroup, RadioItem } from '../../ui/RadioGroup';
import { Select } from '../../ui/Select';
import { blankForm, CATCH_UP_LABELS, checkForm, checkTiming, formFromSchedule, previewLine, REPEAT_LABELS, titleProblem, zoneOptions, type ReminderForm, type ReminderValues, type RepeatPreset } from './reminderModel';
import { useDialogAction } from './useDialogAction';

export interface ReminderDialogProps {
  /** The reminder to change; absent for a new one. */
  readonly reminder: Schedule | undefined;
  /** Saves the values; resolves with the failure text, or `undefined` when the dialog may close. */
  readonly onSave: (values: ReminderValues) => Promise<string | undefined>;
  readonly onDelete?: () => void;
  readonly onClose: () => void;
}

/**
 * The dialog of a new or changed reminder: title, details, start with its zone, a repeat preset or a custom rule, and what to do about
 * missed times. The line "Next: ..." shows what the form would do. A rule the store would refuse shows its error as text under the rule.
 */
export function ReminderDialog({ reminder, onSave, onDelete, onClose }: ReminderDialogProps) {
  const [form, setForm] = useState<ReminderForm>(() => (reminder === undefined ? blankForm(Date.now()) : formFromSchedule(reminder)));
  const { running: saving, failure, clearFailure, run } = useDialogAction(onClose);
  const [touched, setTouched] = useState(false);
  const timing = useMemo(() => checkTiming(form, Date.now(), reminder), [form, reminder]);
  const titleError = touched ? titleProblem(form.title) : undefined;
  const zones = useMemo(() => zoneOptions(form.tzid), [form.tzid]);
  const set = (patch: Partial<ReminderForm>): void => {
    setForm({ ...form, ...patch });
    clearFailure();
  };
  const timingError = (field: 'start' | 'zone' | 'rule'): string | undefined => {
    if (timing.ok || timing.field !== field) return undefined;
    return field === 'rule' && form.custom.trim() === '' && !touched ? undefined : timing.message;
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setTouched(true);
    const check = checkForm(form, Date.now(), reminder);
    if (!check.ok || saving) return;
    await run(() => onSave(check.values));
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={reminder === undefined ? 'New reminder' : 'Edit reminder'}
      size={480}
      data-testid="reminder-dialog"
      onSubmit={(event) => void submit(event)}
      footer={
        <>
          {onDelete !== undefined && (
            <Button variant="danger-quiet" onClick={onDelete} data-testid="reminder-delete">
              Delete reminder
            </Button>
          )}
          <Button variant="quiet" onClick={onClose} data-testid="reminder-cancel">
            Cancel
          </Button>
          <Button variant="primary" type="submit" loading={saving} disabled={touched && (!timing.ok || titleProblem(form.title) !== undefined)} data-testid="reminder-save">
            {reminder === undefined ? 'Create reminder' : 'Save'}
          </Button>
        </>
      }
    >
      <fieldset disabled={saving} style={{ display: 'contents' }}>
        <TextField label="Title" value={form.title} onChange={(event) => set({ title: event.target.value })} error={titleError} data-autofocus data-testid="reminder-title-input" />
        <TextArea label="Details" rows={3} value={form.details} onChange={(event) => set({ details: event.target.value })} data-testid="reminder-details-input" />
        <TextField label="Start" type="datetime-local" value={form.start} onChange={(event) => set({ start: event.target.value })} error={timingError('start')} data-testid="reminder-start-input" />
        <Field label="Zone" error={timingError('zone')}>
          {(control) => <Select {...control} value={form.tzid} onValueChange={(tzid) => set({ tzid })} options={zones.map((zone) => ({ value: zone, label: zone }))} data-testid="reminder-zone-input" />}
        </Field>
        <Field label="Repeat">
          {(control) => (
            <Select
              {...control}
              value={form.preset}
              onValueChange={(preset) => set({ preset: preset as RepeatPreset })}
              options={(Object.keys(REPEAT_LABELS) as RepeatPreset[]).map((preset) => ({ value: preset, label: REPEAT_LABELS[preset] }))}
              data-testid="reminder-repeat-input"
            />
          )}
        </Field>
        {form.preset === 'custom' && (
          <TextField
            label="Rule"
            mono
            placeholder="FREQ=WEEKLY;BYDAY=MO,WE"
            value={form.custom}
            onChange={(event) => set({ custom: event.target.value })}
            help="FREQ with INTERVAL, BYDAY, BYMONTHDAY, BYHOUR, BYMINUTE, COUNT or UNTIL."
            error={timingError('rule')}
            data-testid="reminder-rule-input"
          />
        )}
        {timing.ok && timing.next.length > 0 && <Hint data-testid="reminder-preview">{previewLine(timing.next, form.tzid)}</Hint>}
        <Field label="Missed times">
          {() => (
            <RadioGroup aria-label="Missed times" value={form.catchUp} onValueChange={(catchUp) => set({ catchUp: catchUp as ReminderForm['catchUp'] })}>
              {(Object.keys(CATCH_UP_LABELS) as ReminderForm['catchUp'][]).map((value) => (
                <RadioItem key={value} value={value} label={CATCH_UP_LABELS[value]} data-testid={`reminder-catchup-${value}`} />
              ))}
            </RadioGroup>
          )}
        </Field>
        {failure !== undefined && (
          <Notice tone="danger" data-testid="reminder-error">
            {failure}
          </Notice>
        )}
      </fieldset>
    </Dialog>
  );
}
