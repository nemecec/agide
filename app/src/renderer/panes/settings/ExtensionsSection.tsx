import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExtensionCommandId } from '../../../core/browser/extensions/commands';
import { catalogEntry } from '../../../core/browser/extensions/catalog';
import type { ExtensionStatus, HostPattern, ImportCandidate } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { EXTENSION_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { CandidatesTable } from './extensions/CandidatesTable';
import { extensionCommand, messageOf } from './extensions/commands';
import { ExtensionCard } from './extensions/ExtensionCard';
import { ImportDialog } from './extensions/ImportDialog';
import { MonitorSettings } from './extensions/MonitorSettings';
import { SERVICES, visibleCandidates } from './extensions/model';
import { ReloadNotice } from './extensions/ReloadNotice';
import { RemoveDialog } from './extensions/RemoveDialog';
import { useApplyLock } from './extensions/useApplyLock';
import { useExtensionsState, type MonitorSettings as Monitor } from './extensions/useExtensionsState';
import { useImportFlow } from './extensions/useImportFlow';
import './extensions/extensions.css';

type Scan = { readonly phase: 'running' } | { readonly phase: 'done'; readonly purpose: 'find' | 'check'; readonly candidates: readonly ImportCandidate[] };

/** The servers an extension may reach: its saved list, or the catalog's list before the first import. */
function allowHostsOf(extensionId: string, statuses: readonly ExtensionStatus[] | undefined): readonly HostPattern[] {
  return statuses?.find((status) => status.extensionId === extensionId)?.allowHosts ?? catalogEntry(extensionId)?.defaultAllowHosts ?? [];
}

/**
 * The profile settings section of the browser extensions: find a copy in Chrome or Ardia, review and approve it, choose the services it
 * runs in, the servers it may reach and what it was stopped from reaching, and how Agide looks for newer versions. Extensions come from
 * the user's own Chrome and Ardia profiles; nothing is downloaded. When the section opens it asks for one scan, so the offers of newer
 * versions are current; that scan shows nothing of its own and a failure of it is not shown.
 */
export function ExtensionsSection() {
  const { statuses, monitor, error, refresh } = useExtensionsState();
  const scannedOnOpen = useRef(false);
  const latestStatuses = useRef(statuses);
  latestStatuses.current = statuses;
  const [scan, setScan] = useState<Scan | undefined>(undefined);
  const latestScan = useRef(scan);
  latestScan.current = scan;
  const heading = useRef<HTMLHeadingElement>(null);
  const refocus = useRef(false);
  const { isApplying, guard } = useApplyLock();
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [reloadPending, setReloadPending] = useState<readonly { readonly extensionId: string; readonly service: ServiceId }[]>([]);
  const [removing, setRemoving] = useState<ExtensionStatus | undefined>(undefined);

  /** Open tabs of these services keep the old copy of the extension until they reload. */
  const noteReload = useCallback((extensionId: string, services: readonly ServiceId[]): void => {
    setReloadPending((current) => [...current, ...services.filter((service) => !current.some((entry) => entry.extensionId === extensionId && entry.service === service)).map((service) => ({ extensionId, service }))]);
  }, []);
  const noteApproved = useCallback(
    (extensionId: string) => {
      setProblem(undefined);
      refocus.current = true;
      noteReload(extensionId, latestStatuses.current?.find((status) => status.extensionId === extensionId)?.services ?? []);
    },
    [noteReload],
  );

  /** Runs a command, shows its failure, and reads the state again after a success. */
  const run = useCallback(
    async (id: ExtensionCommandId, input: unknown): Promise<boolean> => {
      try {
        await extensionCommand(id, input);
        setProblem(undefined);
        await refresh();
        return true;
      } catch (failure) {
        setProblem(messageOf(failure));
        return false;
      }
    },
    [refresh],
  );

  useEffect(() => {
    if (scannedOnOpen.current) return;
    scannedOnOpen.current = true;
    void extensionCommand('browser_extensions_scan').then(
      () => refresh(),
      () => undefined,
    );
  }, [refresh]);

  /** Scans Chrome and Ardia; `notice` stays on screen after the scan, as the reason for it. */
  const find = useCallback(
    async (purpose: 'find' | 'check', notice?: string): Promise<void> => {
      setScan({ phase: 'running' });
      try {
        const answer = await extensionCommand<{ candidates: ImportCandidate[] }>('browser_extensions_scan');
        setProblem(notice);
        setScan({ phase: 'done', purpose, candidates: answer.candidates });
      } catch (failure) {
        setScan(undefined);
        setProblem(messageOf(failure));
      }
    },
    [],
  );

  /** After a conflict the Dialog is closed, and a scan that is on screen is made again, so the list does not show what changed. */
  const noteConflict = useCallback(
    (message: string): void => {
      setProblem(message);
      const current = latestScan.current;
      if (current?.phase === 'done') void find(current.purpose, message);
    },
    [find],
  );
  const flow = useImportFlow(refresh, noteApproved, noteConflict);

  /** Runs a change to extensions. Their controls wait until the state after the change is read, so the next change is built from it. */
  const apply = useCallback((extensionIds: readonly string[], id: ExtensionCommandId, input: unknown): Promise<boolean> => guard(extensionIds, () => run(id, input)), [guard, run]);

  const changeMonitor = (change: Partial<Monitor>): Promise<boolean> => run('browser_extensions_set_monitor', change);

  const toggleService = async (status: ExtensionStatus, service: ServiceId, on: boolean): Promise<void> => {
    const services = SERVICES.map((entry) => entry.id).filter((id) => (id === service ? on : status.services.includes(id)));
    if (await apply([status.extensionId], 'browser_extension_set_services', { extensionId: status.extensionId, services })) noteReload(status.extensionId, [service]);
  };

  const reloadTabs = async (extensionIds: readonly string[], service: ServiceId): Promise<void> => {
    if (await apply(extensionIds, 'browser_extension_reload_tabs', { service })) setReloadPending((current) => current.filter((entry) => !(entry.service === service && extensionIds.includes(entry.extensionId))));
  };

  const rollBack = async (status: ExtensionStatus): Promise<void> => {
    if (await apply([status.extensionId], 'browser_extension_rollback', { extensionId: status.extensionId })) noteReload(status.extensionId, status.services);
  };

  const remove = async (clearData: boolean): Promise<void> => {
    if (removing === undefined) return;
    const { extensionId, services } = removing;
    setRemoving(undefined);
    if (await apply([extensionId], 'browser_extension_remove', { extensionId, clearData })) noteReload(extensionId, services);
  };

  const found = scan?.phase === 'done' && scan.purpose === 'find' ? scan : undefined;
  const held = statuses?.flatMap((status) => [status.approved, status.previous].filter((row) => row !== null)) ?? [];
  const shown = found === undefined ? [] : visibleCandidates(found.candidates, held);
  const reviewedId = flow.state?.phase === 'review' ? flow.state.version.extensionId : undefined;
  const reviewedStatus = statuses?.find((status) => status.extensionId === reviewedId);
  const withCard = new Set(statuses?.map((status) => status.extensionId));
  const removedPending = reloadPending.filter((entry) => !withCard.has(entry.extensionId));
  const removedIds = [...new Set(removedPending.map((entry) => entry.extensionId))];
  const removedServices = SERVICES.map((entry) => entry.id).filter((id) => removedPending.some((entry) => entry.service === id));

  /** After an approval the Dialog closes; focus goes to the heading when the button that opened it is gone. */
  useEffect(() => {
    if (flow.state !== undefined || !refocus.current) return;
    const timer = setTimeout(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active.isConnected) return;
      refocus.current = false;
      heading.current?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [flow.state, statuses]);

  return (
    <section className="settings-section" data-testid="settings-extensions">
      <h3 ref={heading} tabIndex={-1} data-testid="extensions-heading">
        Browser extensions
      </h3>
      {statuses === undefined && error === undefined ? <p>Reading the extensions.</p> : null}
      {statuses?.length === 0 ? (
        <EmptyState
          icon={EXTENSION_ICONS.extension.icon}
          title="No browser extensions"
          help="Agide can run the Bitwarden extension in the services you choose, from your Chrome or Ardia."
          data-testid="extensions-empty"
          action={
            <Button size="sm" icon={EXTENSION_ICONS['find-in-browsers'].icon} loading={scan?.phase === 'running'} onClick={() => void find('find')} data-testid="extensions-find">
              Find in Chrome and Ardia
            </Button>
          }
        />
      ) : null}
      {statuses?.map((status) => (
        <ExtensionCard
          key={status.extensionId}
          status={status}
          scan={scan?.phase === 'done' ? scan : undefined}
          reloadPending={reloadPending.filter((entry) => entry.extensionId === status.extensionId).map((entry) => entry.service)}
          applying={isApplying(status.extensionId)}
          onCheckBrowsers={() => void find('check')}
          onImport={flow.start}
          onReview={() => status.pending !== null && flow.review(status.pending)}
          onToggleService={(service, on) => void toggleService(status, service, on)}
          onReload={(service) => void reloadTabs([status.extensionId], service)}
          onHosts={(allowHosts: HostPattern[]) => apply([status.extensionId], 'browser_extension_set_hosts', { extensionId: status.extensionId, allowHosts })}
          onProblem={setProblem}
          onRollback={() => void rollBack(status)}
          onRemove={() => setRemoving(status)}
        />
      ))}
      {removedServices.length === 0 ? null : (
        <div className="extension-removed-reload" data-testid="extensions-removed-reload">
          {removedServices.map((service) => (
            <ReloadNotice key={service} service={service} onReload={() => void reloadTabs(removedIds, service)} disabled={removedIds.some(isApplying)} />
          ))}
        </div>
      )}
      {statuses !== undefined && statuses.length > 0 ? (
        <div className="settings-actions">
          <Button size="sm" icon={EXTENSION_ICONS['find-in-browsers'].icon} loading={scan?.phase === 'running'} onClick={() => void find('find')} data-testid="extensions-find">
            Find in Chrome and Ardia
          </Button>
        </div>
      ) : null}
      {found === undefined ? null : shown.length > 0 ? (
        <CandidatesTable candidates={shown} onImport={flow.start} />
      ) : (
        <Notice tone="info" data-testid="extensions-none-found">
          {found.candidates.length === 0 ? 'No Bitwarden found in your Chrome or Ardia profiles.' : 'Chrome and Ardia have no other version to import.'}
        </Notice>
      )}
      {monitor === undefined ? null : <MonitorSettings monitor={monitor} onChange={changeMonitor} />}
      {(problem ?? error) !== undefined ? (
        <Notice tone="danger" data-testid="extensions-problem">
          {problem ?? error}
        </Notice>
      ) : null}
      {flow.state === undefined ? null : (
        <ImportDialog
          state={flow.state}
          approved={reviewedStatus?.approved ?? null}
          allowHosts={allowHostsOf(reviewedId ?? '', statuses)}
          onApprove={flow.approve}
          onClose={flow.close}
        />
      )}
      {removing === undefined ? null : <RemoveDialog name={removing.name} onRemove={(clearData) => void remove(clearData)} onClose={() => setRemoving(undefined)} />}
    </section>
  );
}
