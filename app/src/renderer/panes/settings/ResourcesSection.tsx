import { useRef, useState } from 'react';
import { builtinDefinition } from '../../../core/coord/builtins';
import type { CoordSettings } from '../../../core/coord/settings';
import { BUILTIN_RESOURCES, type BuiltinResourceId, type ResourceDefinition } from '../../../core/coord/types';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS, REVIEW_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { Switch } from '../../ui/Switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../ui/Table';
import { coordCall, failureText, readSettings, type Outcome } from '../coord/coordCommands';
import { holderName, KIND_WORDS, sortResources } from '../coord/coordModel';
import { plainText } from '../review/plainText';
import { reloadCoordResources, useCoordResources } from '../coord/useCoordResources';
import { CoordSettingsDialog } from './resources/CoordSettingsDialog';
import { definitionSummary, editable, moved } from './resources/definitionModel';
import { BuiltinOnDialog } from './resources/BuiltinOnDialog';
import { RemoveResourceDialog, type LeasesToEnd } from './resources/RemoveResourceDialog';
import { ResourceDialog } from './resources/ResourceDialog';
import { useTreeChoices } from './resources/useTreeChoices';
import '../coord/coord.css';

type Open =
  | { readonly kind: 'define' }
  | { readonly kind: 'edit'; readonly definition: ResourceDefinition }
  | { readonly kind: 'remove'; readonly definition: ResourceDefinition }
  | { readonly kind: 'on'; readonly resourceId: BuiltinResourceId; readonly title: string }
  | { readonly kind: 'settings'; readonly settings: CoordSettings };

/** The visible state of a built-in's switch; its accessible name is the resource. */
function switchLabel(title: string, on: boolean) {
  return (
    <>
      <span className="coord-sr-only">Use {title}</span>
      <span aria-hidden="true">{on ? 'On' : 'Off'}</span>
    </>
  );
}

/**
 * The profile settings section of shared resources (0050 sections 5.2, 5.10 and 5.11; R4: the user defines them). It lists the
 * definitions in their order with Move up and Move down, changes and removes the user's own ones, switches the built-ins on and off
 * (they are never removed), defines new ones in a Dialog, and opens the coordination settings in a Dialog. A removal and a switch
 * either way ask first, in a Dialog that shows a refusal. Each Dialog runs its own change through `useDialogAction`, so an answer
 * that comes after its Dialog has closed touches no other Dialog.
 */
export function ResourcesSection() {
  const { resources, error } = useCoordResources();
  const { folders, senders } = useTreeChoices();
  const [open, setOpen] = useState<Open | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const definitions = sortResources(resources).map((view) => view.definition);
  const ids = definitions.map((definition) => definition.id);
  const off = BUILTIN_RESOURCES.filter((id) => !ids.includes(id));
  const folderTitle = (folderId: string): string | undefined => folders.find((folder) => folder.id === folderId)?.title;
  const section = useRef<HTMLElement>(null);
  /** The place in the table of the row that opened the Dialog; the row may leave the table before the Dialog closes. */
  const openedAt = useRef(0);
  const ending = (resourceId: string): LeasesToEnd => {
    const view = resources.find((candidate) => candidate.definition.id === resourceId);
    const alsoOn = (leaseId: string | undefined): string[] =>
      leaseId === undefined ? [] : sortResources(resources).filter((other) => other.definition.id !== resourceId && other.holders.some((holder) => holder.leaseId === leaseId)).map((other) => plainText(other.definition.title));
    return { holders: (view?.holders ?? []).map((holder) => ({ holder: holderName(holder), own: holder.holderKind === 'user', alsoOn: alsoOn(holder.leaseId) })), waiting: view?.queueLength ?? 0 };
  };
  /** The first control of the row now at the place of the one that opened a Dialog, or New resource when the table is empty. */
  const focusAfter = (): HTMLElement | null => {
    const rows = [...(section.current?.querySelectorAll<HTMLElement>('tbody tr') ?? [])];
    const row = rows[Math.min(openedAt.current, rows.length - 1)];
    return row?.querySelector<HTMLElement>('button:not(:disabled)') ?? section.current?.querySelector<HTMLElement>('[data-testid="resources-new"]') ?? null;
  };
  /** Counts the Dialogs asked for, so the settings that are read for one do not take the place of a later one. */
  const asked = useRef(0);
  const show = (next: Open | undefined): void => {
    asked.current += 1;
    const resourceId = next?.kind === 'on' ? next.resourceId : next?.kind === 'remove' || next?.kind === 'edit' ? next.definition.id : undefined;
    if (resourceId !== undefined) openedAt.current = Math.max(0, [...ids, ...off].indexOf(resourceId as BuiltinResourceId));
    setOpen(next);
  };

  /** A change that a Dialog asks for, with the list read again after it; resolves with the refusal in words. */
  const change = async (call: Promise<Outcome<unknown>>): Promise<string | undefined> => {
    const outcome = await call;
    await reloadCoordResources();
    return outcome.ok ? undefined : failureText(outcome);
  };

  const run = async (call: Promise<Outcome<unknown>>): Promise<boolean> => {
    setBusy(true);
    const outcome = await call;
    setBusy(false);
    setProblem(outcome.ok ? undefined : failureText(outcome));
    await reloadCoordResources();
    return outcome.ok;
  };

  const openSettings = async (): Promise<void> => {
    const own = (asked.current += 1);
    const outcome = await coordCall('coord_settings');
    if (own !== asked.current) return;
    const settings = outcome.ok ? readSettings(outcome.value) : undefined;
    if (!outcome.ok || settings === undefined) {
      setProblem(outcome.ok ? 'Agide answered no settings.' : failureText(outcome));
      return;
    }
    setProblem(undefined);
    setOpen({ kind: 'settings', settings });
  };

  const saved = (): void => {
    show(undefined);
    setProblem(undefined);
    void reloadCoordResources();
  };

  return (
    <section className="settings-section" ref={section} data-testid="settings-resources">
      <h3>Shared resources</h3>
      <p className="coord-quiet">Agent sessions take turns on these. A lease binds only the agents that ask for one; the figures show use outside the leases.</p>
      {error === undefined ? null : (
        <Notice tone="warning" data-testid="resources-read-problem">
          {error}
        </Notice>
      )}
      <Table className="coord-table" aria-label="Shared resource definitions" data-testid="resources-table">
        <TableHead>
          <TableRow>
            <TableHeader>Resource</TableHeader>
            <TableHeader>What it is</TableHeader>
            <TableHeader>
              <span className="coord-sr-only">Order</span>
            </TableHeader>
            <TableHeader>
              <span className="coord-sr-only">Change</span>
            </TableHeader>
            <TableHeader>
              <span className="coord-sr-only">Use</span>
            </TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {definitions.map((definition, index) => (
            <TableRow key={definition.id} data-testid="resources-row" data-resource={definition.id}>
              <TableCell>
                <span className="coord-name">{plainText(definition.title)}</span>
                <span className="coord-cell-note coord-nowrap">
                  {definition.id} <Chip label={KIND_WORDS[definition.kind]} />
                  {definition.builtin ? <Chip label="Built in" className="coord-state-chip" /> : null}
                </span>
              </TableCell>
              <TableCell>{definitionSummary(definition, folderTitle)}</TableCell>
              <TableCell className="coord-nowrap">
                <span className="coord-row-actions">
                  <IconButton label={`Move ${plainText(definition.title)} up`} icon={REVIEW_ICONS['previous-hunk'].icon} size="sm" disabled={busy || index === 0} onClick={() => void run(coordCall('resource_reorder', { resourceIds: moved(ids, definition.id, -1) }))} data-testid="resources-up" />
                  <IconButton label={`Move ${plainText(definition.title)} down`} icon={REVIEW_ICONS['next-hunk'].icon} size="sm" disabled={busy || index === definitions.length - 1} onClick={() => void run(coordCall('resource_reorder', { resourceIds: moved(ids, definition.id, 1) }))} data-testid="resources-down" />
                </span>
              </TableCell>
              <TableCell>
                {editable(definition) ? (
                  <Button size="sm" onClick={() => show({ kind: 'edit', definition })} data-testid="resources-edit">
                    Change
                  </Button>
                ) : null}
              </TableCell>
              <TableCell className="coord-nowrap">
                <span className="coord-row-actions">
                  {definition.builtin ? (
                    <Switch checked onCheckedChange={() => show({ kind: 'remove', definition })} label={switchLabel(plainText(definition.title), true)} disabled={busy} data-testid="resources-builtin" />
                  ) : (
                    <Button size="sm" variant="danger-quiet" onClick={() => show({ kind: 'remove', definition })} data-testid="resources-remove">
                      Remove
                    </Button>
                  )}
                </span>
              </TableCell>
            </TableRow>
          ))}
          {off.map((id) => {
            const builtin = builtinDefinition(id, '', 0);
            return (
              <TableRow key={id} data-testid="resources-row-off" data-resource={id}>
                <TableCell>
                  <span className="coord-name">{builtin.title}</span>
                  <span className="coord-cell-note coord-nowrap">
                    {id} <Chip label="Built in" className="coord-state-chip" />
                  </span>
                </TableCell>
                <TableCell className="coord-quiet">Off</TableCell>
                <TableCell />
                <TableCell />
                <TableCell className="coord-nowrap">
                  <Switch checked={false} onCheckedChange={() => show({ kind: 'on', resourceId: id, title: builtin.title })} label={switchLabel(builtin.title, false)} disabled={busy} data-testid="resources-builtin" />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <div className="settings-actions">
        <Button size="sm" onClick={() => void openSettings()} data-testid="resources-settings">
          Coordination settings…
        </Button>
        <Button size="sm" icon={ACTION_ICONS.add.icon} onClick={() => show({ kind: 'define' })} data-testid="resources-new">
          New resource…
        </Button>
      </div>
      {problem === undefined ? null : (
        <Notice tone="danger" data-testid="resources-problem">
          {problem}
        </Notice>
      )}
      {open?.kind === 'define' ? <ResourceDialog folders={folders} onSaved={saved} onClose={() => show(undefined)} /> : null}
      {open?.kind === 'edit' ? <ResourceDialog editing={open.definition} folders={folders} onSaved={saved} onClose={() => show(undefined)} /> : null}
      {open?.kind === 'settings' ? <CoordSettingsDialog settings={open.settings} senders={senders} onSaved={saved} onClose={() => show(undefined)} /> : null}
      {open?.kind === 'remove' ? (
        <RemoveResourceDialog
          title={plainText(open.definition.title)}
          builtin={open.definition.builtin}
          ending={ending(open.definition.id)}
          fallbackFocus={focusAfter}
          onRemove={() => change(coordCall('resource_delete', { resourceId: open.definition.id }))}
          onClose={() => show(undefined)}
        />
      ) : null}
      {open?.kind === 'on' ? (
        <BuiltinOnDialog title={open.title} fallbackFocus={focusAfter} onSwitchOn={() => change(coordCall('resource_set_builtin', { resourceId: open.resourceId, on: true }))} onClose={() => show(undefined)} />
      ) : null}
    </section>
  );
}
