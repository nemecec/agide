import { useState } from 'react';
import type { CoordSettings, StartedTaskReach } from '../../../../core/coord/settings';
import { Button } from '../../../ui/Button';
import { Dialog } from '../../../ui/Dialog';
import { Field, TextField } from '../../../ui/Field';
import { IconButton } from '../../../ui/IconButton';
import { ACTION_ICONS } from '../../../ui/icons';
import { Notice } from '../../../ui/Notice';
import { Select } from '../../../ui/Select';
import { Switch } from '../../../ui/Switch';
import { isAssistantLeaf, useAssistant } from '../../assistant/assistantStore';
import { useViewSuspension } from '../../browser/suspension';
import { failureText, setCoordSettings } from '../../coord/coordCommands';
import { useDialogAction } from '../../tasks/useDialogAction';
import { changedSettings, settingsFormOf, settingsInputOf, type NumberField, type SettingsErrors, type SettingsForm } from './settingsModel';

export interface SenderChoice {
  readonly leafId: string;
  readonly title: string;
}

const NUMBERS: readonly { readonly field: NumberField; readonly label: string; readonly help: string }[] = [
  { field: 'waitSeconds', label: 'Wait in the call, seconds', help: 'How long resource_acquire waits for a grant before it answers queued; 0 to 115.' },
  { field: 'claimSeconds', label: 'Time to take an offer, seconds', help: 'Counted from the moment the session is told that its lease is ready.' },
  { field: 'offerMinutes', label: 'Longest offer, minutes', help: 'An offer passes to the next request after this, even when the session was busy.' },
  { field: 'waitAlertMinutes', label: 'Alert after a wait of, minutes', help: 'An inbox alert when a request has waited this long.' },
  { field: 'diskPollSeconds', label: 'Read free disk every, seconds', help: 'Free disk is also read after every grant and release.' },
  { field: 'dockerPollSeconds', label: 'Read Docker’s disk every, seconds', help: 'Each reading runs docker system df, which takes a few seconds.' },
  { field: 'retentionDays', label: 'Keep messages for, days', help: 'Older messages between sessions are removed.' },
];

const SWARM_TASK_REACH: readonly { readonly value: StartedTaskReach; readonly label: string }[] = [
  { value: 'ask', label: 'Ask me first' },
  { value: 'allow', label: 'Allow without asking' },
  { value: 'never', label: 'Never allow' },
];

/**
 * The coordination settings of the profile in a Dialog (0050 section 5.10): the waits and polls, the messages between sessions, the
 * trusted senders, the messages of swarm agents to the task sessions they started and the CLI's own cross-session messaging. The form
 * is checked with the contract's schema before it is saved.
 */
export function CoordSettingsDialog({ settings, senders, onSaved, onClose }: { readonly settings: CoordSettings; readonly senders: readonly SenderChoice[]; readonly onSaved: () => void; readonly onClose: () => void }) {
  useViewSuspension(true);
  const [form, setForm] = useState<SettingsForm>(() => settingsFormOf(settings));
  const [errors, setErrors] = useState<SettingsErrors>({});
  const { running: saving, failure, run } = useDialogAction(onSaved);
  const [adding, setAdding] = useState('');
  const { view: assistant } = useAssistant();
  const titleOf = (leafId: string): string => senders.find((sender) => sender.leafId === leafId)?.title ?? (isAssistantLeaf(assistant, leafId) ? 'Assistant' : 'A session that is gone');
  const addable = senders.filter((sender) => !form.trustedSenders.includes(sender.leafId));

  const setNumber = (field: NumberField, value: string): void => {
    setForm((current) => ({ ...current, numbers: { ...current.numbers, [field]: value } }));
    setErrors((current) => {
      const { [field]: _gone, ...rest } = current;
      return rest;
    });
  };

  const save = async (): Promise<void> => {
    const checked = settingsInputOf(form);
    setErrors(checked.errors);
    if (checked.input === undefined) return;
    const changes = changedSettings(settings, checked.input);
    if (Object.keys(changes).length === 0) {
      onSaved();
      return;
    }
    await run(async () => {
      const outcome = await setCoordSettings(changes);
      return outcome.ok ? undefined : failureText(outcome);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Coordination settings"
      size={480}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      data-testid="coord-settings-dialog"
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose} data-testid="coord-settings-cancel">
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} data-testid="coord-settings-save">
            Save
          </Button>
        </>
      }
    >
      <fieldset disabled={saving} style={{ display: 'contents' }}>
        <div className="coord-form">
          {NUMBERS.map(({ field, label, help }, index) => (
            <TextField
              key={field}
              label={label}
              help={help}
              inputMode="numeric"
              value={form.numbers[field]}
              error={errors[field]}
              onChange={(event) => setNumber(field, event.target.value)}
              {...(index === 0 ? { 'data-autofocus': true } : {})}
              data-testid={`coord-setting-${field}`}
            />
          ))}
          <Switch checked={form.messagesEnabled} onCheckedChange={(value) => setForm((current) => ({ ...current, messagesEnabled: value }))} label="Agent sessions may message each other" data-testid="coord-setting-messages" />
          <Field
            label="Swarm agents and the task sessions they started"
            help="For a swarm agent that wants to message a task session it started. Ask me first: the message waits on a card until you allow it. Allow without asking: the message goes through. Never allow: the agent cannot reach that session."
          >
            {(control) => (
              <Select
                {...control}
                value={form.swarmMayMessageStartedTasks}
                onValueChange={(value) => setForm((current) => ({ ...current, swarmMayMessageStartedTasks: value as StartedTaskReach }))}
                options={SWARM_TASK_REACH}
                data-testid="coord-setting-swarm-task-reach"
              />
            )}
          </Field>
          <Field label="Trusted senders" help="A message from a trusted sender tells its recipient that you trust the sender. It is still data and never approves anything." error={errors.trustedSenders}>
            {() => (
              <div className="coord-trusted" data-testid="coord-setting-trusted">
                {form.trustedSenders.length === 0 ? <p className="coord-quiet">No trusted senders.</p> : null}
                <ul className="coord-trusted-list">
                  {form.trustedSenders.map((leafId) => (
                    <li key={leafId} data-testid="coord-trusted-sender">
                      <span>{titleOf(leafId)}</span>
                      <IconButton
                        label={`Stop trusting ${titleOf(leafId)}`}
                        icon={ACTION_ICONS.remove.icon}
                        size="sm"
                        onClick={() => setForm((current) => ({ ...current, trustedSenders: current.trustedSenders.filter((id) => id !== leafId) }))}
                        data-testid="coord-trusted-remove"
                      />
                    </li>
                  ))}
                </ul>
                {addable.length === 0 ? null : (
                  <div className="coord-form-row">
                    <Select aria-label="Session to trust" value={adding} placeholder="Choose a session" onValueChange={setAdding} options={addable.map((sender) => ({ value: sender.leafId, label: sender.title }))} data-testid="coord-trusted-choose" />
                    <Button
                      size="sm"
                      disabled={adding === ''}
                      onClick={() => {
                        setForm((current) => ({ ...current, trustedSenders: [...current.trustedSenders, adding] }));
                        setAdding('');
                      }}
                      data-testid="coord-trusted-add"
                    >
                      Trust
                    </Button>
                  </div>
                )}
              </div>
            )}
          </Field>
          <Switch
            checked={form.cliCrossSession}
            onCheckedChange={(value) => setForm((current) => ({ ...current, cliCrossSession: value }))}
            label="Keep the CLI’s own messaging between sessions"
            data-testid="coord-setting-cli"
          />
          <p className="coord-quiet" data-testid="coord-setting-cli-help">
            Off by default: sessions that Agide starts after the change refuse the Claude CLI’s own cross-session messages and cannot list your other sessions. They can still send to a session whose name they know. On, the CLI&apos;s own messaging works in them again, outside the folder scope and the profile, and Agide does not check it.
          </p>
          {failure === undefined ? null : (
            <Notice tone="danger" data-testid="coord-settings-problem">
              {failure}
            </Notice>
          )}
        </div>
      </fieldset>
    </Dialog>
  );
}
