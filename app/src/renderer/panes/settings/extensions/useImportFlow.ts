import { useCallback, useState } from 'react';
import type { ProfileBrowser } from '../../../../core/browser/extensions/profileBrowsers';
import type { ExtensionVersion } from '../../../../core/browser/extensions/types';
import { extensionCommand, isConflict, messageOf } from './commands';

/** The copy in a browser profile that the user chose to import. */
export interface ImportTarget {
  readonly extensionId: string;
  readonly browser: ProfileBrowser;
  readonly profileFolder: string;
  readonly version: string;
  /** The profile's display name, when the scan had one. */
  readonly profileName?: string | undefined;
}

export type ImportFlowState =
  | { readonly phase: 'importing' }
  | { readonly phase: 'review'; readonly version: ExtensionVersion; readonly profileName?: string | undefined; readonly busy: boolean; readonly failure?: string }
  | { readonly phase: 'failed'; readonly message: string };

export interface ImportFlow {
  /** Undefined while no Dialog is open. */
  readonly state: ImportFlowState | undefined;
  /** Copies the version from the browser profile into the store and opens the review of the copy. */
  readonly start: (target: ImportTarget) => void;
  /** Opens the review of a version that waits for approval. */
  readonly review: (version: ExtensionVersion) => void;
  readonly approve: (acceptedPermissions: readonly string[]) => void;
  /** Closes the Dialog and discards the copy that was under review. */
  readonly close: () => void;
}

/** Discards the copy that a review showed, with the tree hash it showed. A row that is approved or kept for a rollback is not discarded, which the store refuses; a refusal of the discard is ignored. */
async function discardCopy(version: ExtensionVersion): Promise<void> {
  if (version.state === 'approved' || version.state === 'previous') return;
  await extensionCommand('browser_extension_discard', { extensionId: version.extensionId, version: version.version, treeHash: version.treeHash }).catch(() => undefined);
}

/**
 * The steps of an import: copy, review, approve or discard. A copy that was shown and not approved is discarded, since a
 * waiting copy blocks the next import of the extension. `onApproved` hears of the extension after an approval that worked. After a
 * conflict the copy is discarded while the review waits, since the store returns a waiting copy as it is at the next import and the
 * next approval would meet the same conflict; then the review closes and `onConflict` hears the words to show.
 */
export function useImportFlow(refresh: () => Promise<void>, onApproved: (extensionId: string) => void, onConflict: (message: string) => void): ImportFlow {
  const [state, setState] = useState<ImportFlowState | undefined>(undefined);

  const start = useCallback((target: ImportTarget) => {
    setState({ phase: 'importing' });
    extensionCommand<{ version: ExtensionVersion }>('browser_extension_import', { extensionId: target.extensionId, browser: target.browser, profileFolder: target.profileFolder, version: target.version }).then(
      (answer) => setState({ phase: 'review', version: answer.version, profileName: target.profileName, busy: false }),
      (failure: unknown) => setState({ phase: 'failed', message: messageOf(failure) }),
    );
  }, []);

  const review = useCallback((version: ExtensionVersion) => setState({ phase: 'review', version, busy: false }), []);

  const approve = useCallback(
    (acceptedPermissions: readonly string[]) => {
      if (state?.phase !== 'review' || state.busy) return;
      const { version } = state;
      setState({ ...state, busy: true });
      extensionCommand('browser_extension_approve', { extensionId: version.extensionId, version: version.version, treeHash: version.treeHash, acceptedPermissions }).then(
        () => {
          setState(undefined);
          void refresh();
          onApproved(version.extensionId);
        },
        (failure: unknown) => {
          if (isConflict(failure)) {
            void discardCopy(version).then(() => {
              setState(undefined);
              void refresh();
              onConflict(messageOf(failure));
            });
            return;
          }
          setState({ phase: 'review', version, profileName: state.profileName, busy: false, failure: messageOf(failure) });
        },
      );
    },
    [state, refresh, onApproved, onConflict],
  );

  const close = useCallback(() => {
    if (state === undefined || state.phase === 'importing' || (state.phase === 'review' && state.busy)) return;
    setState(undefined);
    if (state.phase !== 'review') return;
    void discardCopy(state.version).then(() => refresh());
  }, [state, refresh]);

  return { state, start, review, approve, close };
}
