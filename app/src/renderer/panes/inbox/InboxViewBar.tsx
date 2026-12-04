import { useState, type FormEvent } from 'react';
import { ITEM_KINDS, ITEM_STATES, type ItemKind, type ItemState } from '../../../core/inbox/types';
import type { InboxView, ViewSort } from '../../../core/inbox/viewTypes';
import type { NodeId } from '../../../core/tree/types';
import { api } from '../../api';
import { useViewSuspension } from '../browser/suspension';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Dialog } from '../../ui/Dialog';
import { Field, TextField } from '../../ui/Field';
import { Menu, type MenuEntry } from '../../ui/Menu';
import { Notice } from '../../ui/Notice';
import { Select } from '../../ui/Select';
import { Tab, TabList, Tabs } from '../../ui/Tabs';
import { formFromView, KIND_LABEL, nextViewPosition, SORT_LABEL, STATE_LABEL, viewFromForm, type ViewForm } from './format';
import './InboxViews.css';

/** The first built-in views keep the test ids that the filter buttons had before there were views. */
const TAB_TEST_ID: Record<string, string> = { all: 'inbox-filter-open', done: 'inbox-filter-done' };

const URGENCY_OPTIONS = [
  { value: 'any', label: 'Any urgency' },
  { value: 'normal', label: 'Normal and high' },
  { value: 'high', label: 'High only' },
];
const SORT_OPTIONS = (Object.keys(SORT_LABEL) as ViewSort[]).map((value) => ({ value, label: SORT_LABEL[value] }));

const toggled = <T,>(list: readonly T[], value: T, on: boolean): T[] => (on ? [...list.filter((entry) => entry !== value), value] : list.filter((entry) => entry !== value));

const newViewId = (): string => `view-${globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10)}`;

type Editing = { readonly kind: 'new' } | { readonly kind: 'edit'; readonly view: InboxView };

function ViewDialog({
  editing,
  shown,
  views,
  paneFolder,
  onClose,
  onSaved,
}: {
  readonly editing: Editing;
  /** The view whose filter the form starts from. */
  readonly shown: InboxView;
  readonly views: readonly InboxView[];
  readonly paneFolder: NodeId | undefined;
  readonly onClose: () => void;
  readonly onSaved: (view: InboxView) => void;
}) {
  useViewSuspension(true);
  const [form, setForm] = useState<ViewForm>(() => formFromView(editing.kind === 'edit' ? editing.view : shown, editing.kind === 'edit' ? editing.view.name : ''));
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const patch = (change: Partial<ViewForm>): void => setForm((current) => ({ ...current, ...change }));

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const target =
      editing.kind === 'edit'
        ? { id: editing.view.id, folderId: editing.view.folderId, position: editing.view.position }
        : { id: newViewId(), folderId: paneFolder ?? null, position: nextViewPosition(views) };
    const made = viewFromForm(form, target);
    if ('error' in made) return setProblem(made.error);
    setBusy(true);
    const result = await api().invoke<InboxView>('inbox_view_save', made.input);
    setBusy(false);
    if (!result.ok) return setProblem(result.error.message);
    onSaved(result.value);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={editing.kind === 'edit' ? 'Edit view' : 'Save view'}
      size={480}
      onSubmit={(event) => void submit(event)}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy} data-testid="inbox-view-save">
            Save view
          </Button>
        </>
      }
    >
      <div className="inbox-view-form" data-testid="inbox-view-dialog">
        <TextField label="Name" value={form.name} onChange={(event) => patch({ name: event.target.value })} data-autofocus data-testid="inbox-view-name" maxLength={80} />
        <fieldset className="inbox-view-group">
          <legend>Kinds</legend>
          {ITEM_KINDS.map((kind: ItemKind) => (
            <Checkbox key={kind} label={KIND_LABEL[kind] ?? kind} checked={form.kinds.includes(kind)} onCheckedChange={(on) => patch({ kinds: toggled(form.kinds, kind, on) })} data-testid={`inbox-view-kind-${kind}`} />
          ))}
          <p className="inbox-view-help">Leave all unchecked to match every kind.</p>
        </fieldset>
        <fieldset className="inbox-view-group">
          <legend>States</legend>
          {ITEM_STATES.map((state: ItemState) => (
            <Checkbox key={state} label={STATE_LABEL[state]} checked={form.states.includes(state)} onCheckedChange={(on) => patch({ states: toggled(form.states, state, on) })} data-testid={`inbox-view-state-${state}`} />
          ))}
          <p className="inbox-view-help">Leave all unchecked to match every state, done items included.</p>
        </fieldset>
        <Field label="Urgency">
          {(control) => <Select {...control} value={form.minUrgency} onValueChange={(value) => patch({ minUrgency: value as ViewForm['minUrgency'] })} options={URGENCY_OPTIONS} data-testid="inbox-view-urgency" />}
        </Field>
        <TextField label="Text" help="Matches the message and the details, ignoring case." value={form.text} onChange={(event) => patch({ text: event.target.value })} data-testid="inbox-view-text" maxLength={240} />
        <Field label="Sort">
          {(control) => <Select {...control} value={form.sort} onValueChange={(value) => patch({ sort: value as ViewSort })} options={SORT_OPTIONS} data-testid="inbox-view-sort" />}
        </Field>
        {problem !== undefined && <Notice tone="danger" data-testid="inbox-view-error">{problem}</Notice>}
      </div>
    </Dialog>
  );
}

/**
 * The views of an inbox pane as tabs, with a menu to save the shown filter as a view, to change a saved view and to
 * delete it. The built-in views have no edit or delete entry.
 */
export function InboxViewBar({
  views,
  shown,
  paneFolder,
  allViews,
  onSelect,
}: {
  /** The views this pane offers. */
  readonly views: readonly InboxView[];
  readonly shown: InboxView;
  readonly paneFolder: NodeId | undefined;
  /** Every view, for the position of a new one. */
  readonly allViews: readonly InboxView[];
  readonly onSelect: (viewId: string) => void;
}) {
  const [editing, setEditing] = useState<Editing | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  const remove = async (view: InboxView): Promise<void> => {
    const result = await api().invoke('inbox_view_delete', { id: view.id });
    if (!result.ok) return setFailure(result.error.message);
    setFailure(undefined);
    if (view.id === shown.id) onSelect('all');
  };
  const entries: MenuEntry[] = [
    { label: 'Save view…', run: () => setEditing({ kind: 'new' }) },
    ...(shown.builtin
      ? []
      : [
          { label: 'Edit this view…', run: () => setEditing({ kind: 'edit', view: shown }) },
          { label: 'Delete this view', danger: true, run: () => void remove(shown) },
        ]),
  ];

  return (
    <div className="inbox-view-bar" data-testid="inbox-view-bar">
      <Tabs value={shown.id} onValueChange={onSelect}>
        <TabList aria-label="Views" className="inbox-view-tabs">
          {views.map((view) => (
            <Tab key={view.id} value={view.id} data-testid={TAB_TEST_ID[view.id] ?? `inbox-view-${view.id}`} data-view-id={view.id} title={view.name}>
              {view.name}
            </Tab>
          ))}
        </TabList>
      </Tabs>
      <Menu align="end" entries={entries} trigger={<Button variant="quiet" size="sm" chevron data-testid="inbox-view-menu">View</Button>} />
      {failure !== undefined && <Notice tone="danger" className="inbox-view-failure">{failure}</Notice>}
      {editing !== undefined && (
        <ViewDialog
          key={editing.kind === 'edit' ? editing.view.id : 'new'}
          editing={editing}
          shown={shown}
          views={allViews}
          paneFolder={paneFolder}
          onClose={() => setEditing(undefined)}
          onSaved={(saved) => {
            setEditing(undefined);
            setFailure(undefined);
            onSelect(saved.id);
          }}
        />
      )}
    </div>
  );
}
