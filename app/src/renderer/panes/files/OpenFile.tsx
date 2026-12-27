import { mixedEndings, MIXED_ENDINGS_NOTICE } from './textEndings';
import { useEffect, useMemo, useState } from 'react';
import type { FileEntry, FileRootRef } from '../../../core/files/types';
import { fileModelUri } from '../../editor/modelUris';
import { CodeEditor, DiffView } from '../../editor';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { EmptyState } from '../../ui/EmptyState';
import { MOUNT_ENTRY_ICONS } from '../../ui/icons';
import { plainText } from '../review/plainText';
import { bannersOf, dirtyOf, readOnlyOf } from './fileBuffer';
import { FileBanners } from './FileBanners';
import { baseNameOf, compareModelUri, editorLanguageOf, refusalView, sizeLabel } from './filePaneModel';
import { useOpenFile } from './useOpenFile';

export interface OpenFileProps {
  readonly root: FileRootRef;
  readonly path: string;
  /** The listing entry of the file, when the browser shows it. */
  readonly entry?: FileEntry | undefined;
  readonly wordWrap: 'on' | 'off';
  onDirtyChange(dirty: boolean): void;
  onDiscardReady?(discard: () => void): void;
}

/** One file in the pane: its banners, the editor, and the metadata view for a file that does not open as text. */
export function OpenFile({ root, path, entry, wordWrap, onDirtyChange, onDiscardReady }: OpenFileProps) {
  const { session, edit, save, reload, keepMine, discard } = useOpenFile(root, path);
  useEffect(() => onDiscardReady?.(discard), [discard, onDiscardReady]);
  const [comparing, setComparing] = useState(false);
  const dirty = dirtyOf(session);
  const mixed = useMemo(() => mixedEndings(session.file?.text ?? ''), [session.file?.text]);
  const loading = session.status === 'loading' || session.status === 'idle';
  useEffect(() => {
    // Whether the file has unsaved text is known once it is read.
    if (!loading) onDirtyChange(dirty);
  }, [loading, dirty, onDirtyChange]);
  useEffect(() => {
    if (!session.conflict) setComparing(false);
  }, [session.conflict]);

  if (loading)
    return (
      <p className="file-muted file-pad" role="status" data-testid="file-loading">
        Loading…
      </p>
    );
  if (session.status !== 'ready' || session.file === undefined) {
    const view = refusalView(session.reason, session.message);
    const size = entry?.size === undefined ? '' : `, ${sizeLabel(entry.size)}`;
    return (
      <EmptyState
        data-testid="file-unavailable"
        data-status={session.status}
        data-reason={session.reason}
        icon={MOUNT_ENTRY_ICONS.other.icon}
        title={view.title}
        help={`${plainText(baseNameOf(path))}${size}. ${view.help}`}
      />
    );
  }

  const uri = fileModelUri(root, path) + (root.kind === 'mount' ? '?view=files' : '');
  const file = session.file;
  const readOnly = readOnlyOf(session) !== undefined || mixed;
  const language = editorLanguageOf(file.language);
  const copy = (): void => void navigator.clipboard?.writeText(session.buffer).catch(() => undefined);
  return (
    <div className="file-open" data-testid="file-open" data-path={path}>
      <div className="file-open-head">
        <span className="file-open-name" data-testid="file-name">
          {plainText(path)}
        </span>
        {dirty ? <Chip tone="warning" label="Unsaved changes" data-testid="file-dirty" /> : null}
        {session.message === undefined ? null : (
          <span className="file-muted" role="status" data-testid="file-message">
            {plainText(session.message)}
          </span>
        )}
        <Button size="sm" variant="primary" disabled={readOnly || !dirty || session.saving} loading={session.saving} onClick={() => void save()} data-testid="file-save">
          Save
        </Button>
      </div>
      {mixed ? <p role="status">{MIXED_ENDINGS_NOTICE}</p> : null}
      <FileBanners banners={bannersOf(session).filter(banner => !mixed || banner.kind !== 'notice' || banner.notice !== 'crlf')} onReload={() => void reload()} onKeepMine={keepMine} onCompare={() => setComparing(true)} onCopy={copy} onDiscard={discard} />
      {comparing ? (
        <div className="file-compare" data-testid="file-compare">
          <div className="file-compare-head">
            <span className="file-muted">{session.disk === undefined ? 'The text on disk could not be read. Reload to see it.' : 'Disk on the left, your text on the right.'}</span>
            <Button size="sm" onClick={() => setComparing(false)} data-testid="file-compare-close">
              Back to editing
            </Button>
          </div>
          {session.disk === undefined ? null : (
            <DiffView
              original={{ uri: compareModelUri(root, path), text: session.disk.text, language }}
              modified={{ uri, text: session.buffer, language }}
              renderSideBySide
              collapseUnchanged={false}
              purpose="compare"
            />
          )}
        </div>
      ) : (
        <div className="file-editor" data-testid="file-editor">
          <CodeEditor uri={uri} value={session.buffer} language={language} purpose="code" readOnly={readOnly} wordWrap={wordWrap} onChange={edit} onSave={() => void save()} />
        </div>
      )}
    </div>
  );
}
