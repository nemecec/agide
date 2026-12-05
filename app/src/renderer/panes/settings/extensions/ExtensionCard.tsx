import type { ExtensionStatus, HostPattern, ImportCandidate } from '../../../../core/browser/extensions/types';
import type { ServiceId } from '../../../../core/browser/types';
import { Button } from '../../../ui/Button';
import { Card } from '../../../ui/Card';
import { Chip } from '../../../ui/Chip';
import { Hint } from '../../../ui/Hint';
import { EXTENSION_ICONS } from '../../../ui/icons';
import { Notice } from '../../../ui/Notice';
import { AllowedServers } from './AllowedServers';
import { BlockedRequests } from './BlockedRequests';
import { addHost, dateText, offerOf, profileText, sourceText, unsignedNotice, verificationOf } from './model';
import { ServiceSwitches } from './ServiceSwitches';
import type { ImportTarget } from './useImportFlow';

export interface ScanResult {
  readonly candidates: readonly ImportCandidate[];
}

export interface ExtensionCardProps {
  readonly status: ExtensionStatus;
  /** The result of the last scan of Chrome and Ardia, when there was one. */
  readonly scan: ScanResult | undefined;
  readonly reloadPending: readonly ServiceId[];
  /** A change to the extension is being applied; its controls wait. */
  readonly applying: boolean;
  readonly onCheckBrowsers: () => void;
  readonly onImport: (target: ImportTarget) => void;
  readonly onReview: () => void;
  readonly onToggleService: (service: ServiceId, on: boolean) => void;
  readonly onReload: (service: ServiceId) => void;
  readonly onHosts: (hosts: HostPattern[]) => Promise<boolean>;
  readonly onProblem: (message: string) => void;
  readonly onRollback: () => void;
  readonly onRemove: () => void;
}

const AUTOFILL_HELP = 'For suggestions in login fields, turn on Bitwarden\'s autofill suggestions: Bitwarden, Settings, Autofill.';

/** One imported extension: what is approved and how it was checked, the update on offer, the services, the allowed servers and the blocked requests. */
export function ExtensionCard({ status, scan, reloadPending, applying, onCheckBrowsers, onImport, onReview, onToggleService, onReload, onHosts, onProblem, onRollback, onRemove }: ExtensionCardProps) {
  const { approved, pending, previous } = status;
  const check = approved === null ? undefined : verificationOf(approved.verification);
  const offer = offerOf(status, scan?.candidates ?? []);
  const unsigned = approved === null ? undefined : unsignedNotice(approved.verification);
  const meta = approved === null ? (status.changedOnDisk ? 'Not loaded' : 'Not approved yet') : `Version ${approved.version} · imported ${dateText(approved.importedAt)} · ${sourceText(approved.source)}`;

  const allow = (host: string): void => {
    const edit = addHost(status.allowHosts, host);
    if (edit.ok) void onHosts(edit.hosts);
    else onProblem(edit.message);
  };

  return (
    <Card
      title={status.name}
      meta={meta}
      data-testid={`extension-${status.extensionId}`}
      actions={
        <>
          <Button size="sm" icon={EXTENSION_ICONS['find-in-browsers'].icon} onClick={onCheckBrowsers} data-testid="extension-check-browsers">
            Check Chrome and Ardia for updates
          </Button>
          {previous === null ? null : (
            <Button size="sm" icon={EXTENSION_ICONS.rollback.icon} onClick={onRollback} disabled={applying} data-testid="extension-rollback">
              Roll back to {previous.version}
            </Button>
          )}
          <Button size="sm" variant="danger-quiet" onClick={onRemove} disabled={applying} data-testid="extension-remove">
            Remove…
          </Button>
        </>
      }
    >
      <Hint data-testid="extension-id">
        Extension ID <code className="extension-id">{status.extensionId}</code>
      </Hint>
      <div className="extension-chips">
        {check === undefined ? null : <Chip tone={check.tone} icon={EXTENSION_ICONS[check.icon].icon} label={check.label} data-testid="extension-verification" />}
        {status.stale && status.ageDays !== null ? <Chip tone="warning" icon={EXTENSION_ICONS.stale.icon} label={`${status.ageDays} days old`} data-testid="extension-stale" /> : null}
      </div>
      {status.stale ? <Hint data-testid="extension-stale-help">The browser wrote this version long ago. If Bitwarden asks you to update, import a newer version from Chrome or Ardia.</Hint> : null}
      {unsigned === undefined ? null : (
        <Notice tone="danger" data-testid="extension-unsigned">
          {unsigned}
        </Notice>
      )}
      {status.changedOnDisk ? (
        <Notice tone="danger" data-testid="extension-changed">
          The saved copy changed on disk, so Agide does not load it. Find it in Chrome or Ardia and import it again.
        </Notice>
      ) : null}
      {pending === null ? null : (
        <Notice tone="warning" data-testid="extension-pending">
          Version {pending.version} waits for your approval.{' '}
          <Button size="sm" onClick={onReview} data-testid="extension-review">
            Review…
          </Button>
        </Notice>
      )}
      {offer === undefined ? null : (
        <Notice tone="info" data-testid="extension-update">
          {`Version ${offer.version} is in your ${profileText(offer.browser, offer.profileName, offer.profileFolder)}.`}{' '}
          <Button size="sm" icon={EXTENSION_ICONS.update.icon} onClick={() => onImport({ extensionId: status.extensionId, browser: offer.browser, profileFolder: offer.profileFolder, version: offer.version, profileName: offer.profileName })} data-testid="extension-update-import">
            Import…
          </Button>
        </Notice>
      )}
      {scan !== undefined && offer === undefined ? <Hint data-testid="extension-up-to-date">Chrome and Ardia have no newer version.</Hint> : null}
      <Hint>{AUTOFILL_HELP}</Hint>
      {applying ? (
        <Hint role="status" data-testid="extension-applying">
          Applying the change
        </Hint>
      ) : null}
      <ServiceSwitches services={status.services} reloadPending={reloadPending} onToggle={onToggleService} onReload={onReload} disabled={applying} />
      <AllowedServers hosts={status.allowHosts} onChange={onHosts} disabled={applying} />
      <BlockedRequests blocked={status.blocked} allowHosts={status.allowHosts} onAllow={allow} disabled={applying} />
    </Card>
  );
}
