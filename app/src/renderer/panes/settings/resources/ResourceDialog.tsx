import { useState } from 'react';
import { DOCKER_DISK_LIMIT_MIB, RESOURCE_ADVICE_MAX, RESOURCE_TITLE_MAX, type ResourceDefinition } from '../../../../core/coord/types';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Dialog } from '../../../ui/Dialog';
import { Field, TextArea, TextField } from '../../../ui/Field';
import { Notice } from '../../../ui/Notice';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { Select } from '../../../ui/Select';
import { useViewSuspension } from '../../browser/suspension';
import { plainText } from '../../review/plainText';
import { useDialogAction } from '../../tasks/useDialogAction';
import { coordCall, failureText } from '../../coord/coordCommands';
import { formatAmount } from '../../coord/coordModel';
import { changesOf, definitionOf, emptyForm, formOf, type DefinitionForm, type FieldErrors } from './definitionModel';

export interface FolderChoice {
  readonly id: string;
  readonly title: string;
}

const ID_TAKEN = 'A resource with this id exists already';

const MEASURES = [
  { value: 'none', label: 'A fixed capacity' },
  { value: 'disk', label: 'Free disk of a folder’s volume' },
  { value: 'docker-disk', label: 'Docker’s disk use' },
] as const;

/**
 * The Dialog that defines a resource or changes one (0050 section 5.11): title, id, kind, unit, capacity, maximum amount, what
 * measures it, the floor or the limit, the advice for agents, the hold limits, the idle release, the yield grace and the folder
 * whose sessions may use it. The form is checked with the contract's schema before it is sent, and the handler's own refusal shows
 * in the Dialog. An edit keeps the id, the kind, the unit and what measures it; a built-in also keeps its title and folder.
 */
export function ResourceDialog({ editing, folders, onSaved, onClose }: { readonly editing?: ResourceDefinition; readonly folders: readonly FolderChoice[]; readonly onSaved: () => void; readonly onClose: () => void }) {
  useViewSuspension(true);
  const [form, setForm] = useState<DefinitionForm>(() => (editing === undefined ? emptyForm() : formOf(editing)));
  const [errors, setErrors] = useState<FieldErrors>({});
  const { running: saving, failure, clearFailure, run } = useDialogAction(onSaved);
  const builtin = editing?.builtin === true;
  const set = <K extends keyof DefinitionForm>(key: K, value: DefinitionForm[K]): void => {
    clearFailure();
    setForm((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (current[key] === undefined) return current;
      const { [key]: _gone, ...rest } = current;
      return rest;
    });
  };
  const counted = form.kind === 'counted';

  const save = async (): Promise<void> => {
    const { input, errors: wrong } = definitionOf(form, editing === undefined ? 'define' : 'edit');
    setErrors(wrong);
    if (input === undefined) return;
    await run(async () => {
      const outcome = editing === undefined ? await coordCall('resource_define', { definition: input }) : await coordCall('resource_update', { resourceId: editing.id, changes: changesOf(editing, input) });
      if (outcome.ok) return undefined;
      return editing === undefined && outcome.code === 'invalid_input' && / exists/.test(outcome.message) ? ID_TAKEN : failureText(outcome);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={editing === undefined ? 'New shared resource' : `Change ${plainText(editing.title)}`}
      size={480}
      description="Agent sessions take turns on a resource: one at a time for an exclusive one, up to its amount for a counted one. Leases bind only the agents that ask for them."
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      data-testid="coord-resource-dialog"
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose} data-testid="coord-resource-cancel">
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} data-testid="coord-resource-save">
            {editing === undefined ? 'Define' : 'Save'}
          </Button>
        </>
      }
    >
      <fieldset disabled={saving} style={{ display: 'contents' }}>
        <div className="coord-form">
          <TextField label="Title" value={form.title} maxLength={RESOURCE_TITLE_MAX} error={errors.title} onChange={(event) => set('title', event.target.value)} data-autofocus disabled={builtin} data-testid="coord-field-title" />
          <TextField
            label="Id"
            mono
            help="Agents name the resource by it: lower-case letters, digits and dashes."
            value={form.id}
            error={errors.id ?? (failure === ID_TAKEN ? ID_TAKEN : undefined)}
            disabled={editing !== undefined}
            onChange={(event) => set('id', event.target.value)}
            data-testid="coord-field-id"
          />
          <Field label="Kind" error={errors.kind}>
            {() => (
              <SegmentedControl
                aria-label="Kind"
                value={form.kind}
                onValueChange={(value) => editing === undefined && set('kind', value as DefinitionForm['kind'])}
                segments={[
                  { value: 'exclusive', label: 'Exclusive', testId: 'coord-kind-exclusive', disabled: editing !== undefined },
                  { value: 'counted', label: 'Counted', testId: 'coord-kind-counted', disabled: editing !== undefined },
                ]}
              />
            )}
          </Field>
          {counted ? (
            <>
              <Field label="Measured by" error={errors.measure}>
                {(control) => (
                  <Select {...control} value={form.measure} disabled={editing !== undefined} onValueChange={(value) => set('measure', value as DefinitionForm['measure'])} options={MEASURES} data-testid="coord-field-measure" />
                )}
              </Field>
              {form.measure === 'none' ? (
                <>
                  <Field label="Unit" error={errors.unit}>
                    {(control) => (
                      <Select
                        {...control}
                        value={form.unit}
                        disabled={editing !== undefined}
                        onValueChange={(value) => set('unit', value as DefinitionForm['unit'])}
                        options={[
                          { value: 'count', label: 'Count' },
                          { value: 'MiB', label: 'MiB' },
                        ]}
                        data-testid="coord-field-unit"
                      />
                    )}
                  </Field>
                  <TextField label="Capacity" inputMode="numeric" value={form.capacity} error={errors.capacity} onChange={(event) => set('capacity', event.target.value)} data-testid="coord-field-capacity" />
                </>
              ) : null}
              {form.measure === 'disk' ? (
                <>
                  <TextField label="Folder" mono help="The free space of the volume that holds this folder." value={form.folder} error={errors.folder} disabled={builtin} onChange={(event) => set('folder', event.target.value)} data-testid="coord-field-folder" />
                  <TextField label="Floor in MiB" inputMode="numeric" help="Free space that no lease may take." value={form.floorMiB} error={errors.floorMiB} onChange={(event) => set('floorMiB', event.target.value)} data-testid="coord-field-floor" />
                </>
              ) : null}
              {form.measure === 'docker-disk' ? (
                <TextField label="Limit in MiB" inputMode="numeric" help={`Docker's images, containers, volumes and build cache together. ${formatAmount(DOCKER_DISK_LIMIT_MIB, 'MiB')} is a suggestion to start from, not a measurement: set what Docker may use on this Mac.`} value={form.limitMiB} error={errors.limitMiB} onChange={(event) => set('limitMiB', event.target.value)} data-testid="coord-field-limit" />
              ) : null}
              <TextField label="Most one lease may take" inputMode="numeric" help="Empty for no limit beyond what is available." value={form.maxAmount} error={errors.maxAmount} onChange={(event) => set('maxAmount', event.target.value)} data-testid="coord-field-max-amount" />
            </>
          ) : null}
          <TextArea label="Advice for agents" help="Shown to agents with the resource, for example “Acquire before pnpm e2e”." value={form.advice} maxLength={RESOURCE_ADVICE_MAX} error={errors.advice} onChange={(event) => set('advice', event.target.value)} data-testid="coord-field-advice" />
          <div className="coord-form-row">
            <TextField label="Default hold, minutes" inputMode="numeric" value={form.defaultHoldMinutes} error={errors.defaultHoldMinutes} onChange={(event) => set('defaultHoldMinutes', event.target.value)} data-testid="coord-field-default-hold" />
            <TextField label="Longest hold, minutes" inputMode="numeric" value={form.maxHoldMinutes} error={errors.maxHoldMinutes} onChange={(event) => set('maxHoldMinutes', event.target.value)} data-testid="coord-field-max-hold" />
          </div>
          <div className="coord-form-row">
            <div className="coord-form-stack">
              <TextField label="Release an idle holder after, minutes" inputMode="numeric" value={form.idleReleaseMinutes} error={errors.idleReleaseMinutes} disabled={form.idleNever} onChange={(event) => set('idleReleaseMinutes', event.target.value)} data-testid="coord-field-idle" />
              <Checkbox checked={form.idleNever} onCheckedChange={(value) => set('idleNever', value)} label="Never for idleness" data-testid="coord-field-idle-never" />
            </div>
            <div className="coord-form-stack">
              <TextField label="Time to answer before the end, minutes" inputMode="numeric" value={form.yieldGraceMinutes} error={errors.yieldGraceMinutes} disabled={form.graceNone} onChange={(event) => set('yieldGraceMinutes', event.target.value)} data-testid="coord-field-grace" />
              <Checkbox checked={form.graceNone} onCheckedChange={(value) => set('graceNone', value)} label="End at once, without asking" data-testid="coord-field-grace-none" />
            </div>
          </div>
          <Field label="Sessions that may use it" error={errors.folderId}>
            {(control) => (
              <Select
                {...control}
                value={form.folderId === '' ? 'all' : form.folderId}
                onValueChange={(value) => set('folderId', value === 'all' ? '' : value)}
                options={[{ value: 'all', label: 'Every session of the profile' }, ...folders.map((folder) => ({ value: folder.id, label: `The sessions in ${folder.title}` }))]}
                data-testid="coord-field-folder-scope"
              />
            )}
          </Field>
          {failure === undefined || failure === ID_TAKEN ? null : (
            <Notice tone="danger" data-testid="coord-resource-problem">
              {failure}
            </Notice>
          )}
        </div>
      </fieldset>
    </Dialog>
  );
}
