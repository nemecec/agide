import type { FileEntry, FileRootRef } from '../../../core/files/types';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS, MOUNT_ENTRY_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { Switch } from '../../ui/Switch';
import { plainText } from '../review/plainText';
import { directoryOf } from './filePaneModel';
import './filePane.css';

export interface FileBrowserProps {
  readonly root: FileRootRef;
  /** The directory shown, relative to the root; '' is the root. */
  readonly directory: string;
  readonly entries: readonly FileEntry[];
  readonly showHidden: boolean;
  /** The file that is open, so its row is marked. */
  readonly selected?: string;
  readonly status?: 'loading' | 'ready' | 'error';
  /** Why the listing failed. */
  readonly message?: string;
  /** The listing stopped at its limit. */
  readonly truncated?: boolean;
  onOpenFile(path: string): void;
  onOpenDirectory(path: string): void;
  onShowHidden(show: boolean): void;
  onRefresh?(): void;
}

/** What a row can do: a link that leaves the root or points nowhere is shown and never opened. */
export function entryKind(entry: FileEntry): { readonly glyph: keyof typeof MOUNT_ENTRY_ICONS; readonly openable: boolean; readonly note?: string } {
  if (entry.type === 'directory') return { glyph: 'directory', openable: true };
  if (entry.type === 'file') return { glyph: 'file', openable: true };
  if (entry.type === 'link') {
    if (entry.link === 'outside') return { glyph: 'link-out', openable: false, note: 'Points outside this folder' };
    if (entry.link === 'dangling') return { glyph: 'link', openable: false, note: 'Points at nothing' };
    return { glyph: 'link', openable: true };
  }
  return { glyph: 'other', openable: false, note: 'Not a regular file' };
}

/** The listing of one directory of a root with the "Show hidden files" switch. Names are agent text and show with their control characters escaped. */
export function FileBrowser({ directory, entries, showHidden, selected, status = 'ready', message, truncated = false, onOpenFile, onOpenDirectory, onShowHidden, onRefresh }: FileBrowserProps) {
  return (
    <nav className="file-browser" data-testid="file-browser" data-directory={directory} aria-label="Files">
      <div className="file-browser-head">
        <Switch checked={showHidden} onCheckedChange={onShowHidden} label="Show hidden files" data-testid="file-show-hidden" />
        {onRefresh ? <IconButton label={ACTION_ICONS.reload.label} icon={ACTION_ICONS.reload.icon} size="sm" onClick={onRefresh} data-testid="file-refresh" /> : null}
      </div>
      <p className="file-browser-path" data-testid="file-directory">
        {directory === '' ? 'Top folder' : plainText(directory)}
      </p>
      {status === 'error' ? <Notice tone="danger">{plainText(message ?? 'The folder could not be listed.')}</Notice> : null}
      {status === 'loading' ? (
        <p className="file-muted" role="status">
          Loading…
        </p>
      ) : null}
      {status === 'ready' && entries.length === 0 && directory === '' ? <EmptyState icon={MOUNT_ENTRY_ICONS.directory.icon} title="Nothing here" help="This folder has no files to show." /> : null}
      <ul className="file-entries" role="list">
        {directory !== '' ? (
          <li>
            <button type="button" className="file-entry" data-testid="file-up" onClick={() => onOpenDirectory(directoryOf(directory))}>
              <Icon icon={MOUNT_ENTRY_ICONS.directory.icon} size="sm" />
              <span className="file-entry-name">..</span>
            </button>
          </li>
        ) : null}
        {entries.map((entry) => {
          const kind = entryKind(entry);
          const glyph = MOUNT_ENTRY_ICONS[kind.glyph];
          return (
            <li key={entry.path}>
              <button
                type="button"
                className="file-entry"
                data-testid="file-entry"
                data-path={entry.path}
                data-type={entry.type}
                data-hidden={entry.hidden || undefined}
                aria-current={entry.path === selected ? 'true' : undefined}
                disabled={!kind.openable}
                title={kind.note}
                onClick={() => (entry.type === 'directory' ? onOpenDirectory(entry.path) : onOpenFile(entry.path))}
              >
                <Icon icon={glyph.icon} size="sm" />
                <span className="file-entry-name">{plainText(entry.name)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {truncated ? <Notice tone="warning">The list is cut at its limit.</Notice> : null}
    </nav>
  );
}
