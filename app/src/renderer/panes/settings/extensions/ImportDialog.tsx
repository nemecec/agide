import { useState } from 'react';
import { addedPermissions, permissionKey } from '../../../../core/browser/extensions/permissionRules';
import type { ExtensionVersion, HostPattern, VersionState } from '../../../../core/browser/extensions/types';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Chip } from '../../../ui/Chip';
import { Dialog } from '../../../ui/Dialog';
import { Disclosure } from '../../../ui/Disclosure';
import { Hint } from '../../../ui/Hint';
import { EXTENSION_ICONS } from '../../../ui/icons';
import { Notice } from '../../../ui/Notice';
import { plainText } from '../../browser/extensions/cleanText';
import { useViewSuspension } from '../../browser/suspension';
import { addedText, capabilityLines, detailLines, formatBytes, sourceText, unsignedNotice, verificationOf } from './model';
import type { ImportFlowState } from './useImportFlow';

export interface ImportDialogProps {
  readonly state: ImportFlowState;
  /** The approved version of the extension, for the permissions that the new one adds. */
  readonly approved: ExtensionVersion | null;
  /** The servers the extension may reach: the saved list, or the catalog's for a first import. */
  readonly allowHosts: readonly HostPattern[];
  readonly onApprove: (acceptedPermissions: readonly string[]) => void;
  readonly onClose: () => void;
}

function Details({ version }: { readonly version: ExtensionVersion }) {
  return (
    <Disclosure label="Permissions in the manifest" data-testid="extension-import-details">
      <ul className="extension-abilities">
        {detailLines(version.permissions).map((line, index) => (
          <li key={`${index}:${line}`}>{line}</li>
        ))}
      </ul>
    </Disclosure>
  );
}

/** Why a row that the import returned does not wait for approval: the store keeps it already. */
const NOT_WAITING: Readonly<Record<Exclude<VersionState, 'pending' | 'refused'>, string>> = {
  approved: 'This version is imported already.',
  previous: 'This version is kept as the earlier one. Roll back on the extension\'s card runs it again.',
  changed: 'The saved copy of this version changed on disk. Find it in Chrome or Ardia and import it again.',
};

/**
 * The review of a copy before it runs: what it is, how it was checked, what it can do in words and, for an update, each permission
 * it adds as a tick that Import waits for. Everything the extension wrote is drawn as text. The Dialog is open for as long as it is
 * mounted, and the parent mounts it for one import at a time, so the ticks start empty for each.
 */
export function ImportDialog({ state, approved, allowHosts, onApprove, onClose }: ImportDialogProps) {
  useViewSuspension(true);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [confirmedUnsigned, setConfirmedUnsigned] = useState(false);
  const review = state.phase === 'review' ? state : undefined;
  const version = review?.version;
  const added = version === undefined || approved === null ? [] : addedPermissions(approved.permissions, version.permissions);
  const working = state.phase === 'importing' || review?.busy === true;
  const settled = version !== undefined && version.state !== 'pending';
  const unsigned = version === undefined ? undefined : unsignedNotice(version.verification);
  const ready = added.every((entry) => ticked.has(permissionKey(entry))) && (unsigned === undefined || confirmedUnsigned);
  const toggle = (key: string, on: boolean): void => setTicked((current) => new Set(on ? [...current, key] : [...current].filter((entry) => entry !== key)));
  const check = version === undefined ? undefined : verificationOf(version.verification);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={version === undefined ? 'Import from Chrome or Ardia' : `Import ${version.name}`}
      size={480}
      data-testid="extension-import-dialog"
      footer={
        <>
          <Button data-dialog-cancel disabled={working} onClick={onClose} data-testid="extension-import-cancel">
            {settled || state.phase === 'failed' ? 'Close' : 'Cancel'}
          </Button>
          {review === undefined || settled ? null : (
            <Button variant="primary" loading={review.busy} disabled={!ready} onClick={() => onApprove(added.map(permissionKey))} data-testid="extension-import-confirm">
              Import
            </Button>
          )}
        </>
      }
    >
      {state.phase === 'importing' ? <Hint data-testid="extension-import-busy">Copying and checking the files…</Hint> : null}
      {state.phase === 'failed' ? (
        <Notice tone="danger" data-testid="extension-import-failure">
          {state.message}
        </Notice>
      ) : null}
      {version === undefined || check === undefined ? null : (
        <>
          <p>
            <strong>{version.name}</strong> {version.version}
          </p>
          <Hint data-testid="extension-import-id">
            Extension ID <code className="extension-id">{version.extensionId}</code>
          </Hint>
          <Hint data-testid="extension-import-source">{sourceText(version.source, review?.profileName)}</Hint>
          {version.state === 'refused' ? (
            <Notice tone="danger" data-testid="extension-import-refusal">
              {plainText(version.refusal ?? '')}
            </Notice>
          ) : version.state !== 'pending' ? (
            <Notice tone="info" data-testid="extension-import-present">
              {NOT_WAITING[version.state]}
            </Notice>
          ) : (
            <>
              <div className="extension-chips">
                <Chip tone={check.tone} icon={EXTENSION_ICONS[check.icon].icon} label={check.label} data-testid="extension-import-verification" />
              </div>
              {unsigned === undefined ? null : (
                <>
                  <Notice tone="danger" data-testid="extension-import-unsigned">
                    {unsigned}
                  </Notice>
                  <Checkbox checked={confirmedUnsigned} onCheckedChange={setConfirmedUnsigned} label="I understand Agide cannot tie these files to the Chrome Web Store" data-testid="extension-import-unsigned-confirm" />
                </>
              )}
              <p data-testid="extension-import-size">Size {formatBytes(version.bytes)}</p>
              <ul className="extension-abilities" data-testid="extension-import-capabilities">
                {capabilityLines(version, allowHosts).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <Details version={version} />
              {added.length === 0 ? null : (
                <div className="extension-added" data-testid="extension-import-added">
                  <Hint>This version asks for more than the approved one. Tick each to accept it.</Hint>
                  {added.map((entry, index) => (
                    <Checkbox key={permissionKey(entry)} checked={ticked.has(permissionKey(entry))} onCheckedChange={(on) => toggle(permissionKey(entry), on)} label={addedText(entry)} data-testid={`extension-import-added-${index}`} />
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}
      {review?.failure === undefined ? null : (
        <Notice tone="danger" data-testid="extension-import-failure">
          {review.failure}
        </Notice>
      )}
    </Dialog>
  );
}
