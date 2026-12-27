import { openSurface } from '../openSurface';
import { useEffect, useState, type KeyboardEvent } from 'react';
import type { Mount, MountEntry } from '../../../core/mounts/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { CONTROL_ICONS, MOUNT_ENTRY_ICONS, NOTE_ICONS } from '../../ui/icons';
import { Tooltip } from '../../ui/Tooltip';
import { openFilePane } from '../files/openFilePane';
import { callCommand } from '../notes/commandCall';
import { plainText } from '../review/plainText';
import { listDirectory, type Listing } from './mountApi';
import { opensFromRow, routeOf } from './mountModel';
import { selectMountPath, useMount } from './useMount';
import './mounts.css';

/** The indent of a row: the leaf's depth plus the rows' own depth, as the agent rows under a session. */
const indent = (depth: number): string => `calc(var(--agide-space-1) + ${String(depth)} * 14px + 22px)`;

function EntryRow({ mount, entry, depth, open, onToggle, onFailure }: { readonly mount: Mount; readonly entry: MountEntry; readonly depth: number; readonly open: boolean; onToggle(): void; onFailure(message: string | undefined): void }) {
  const directory = entry.type === 'directory';
  const outside = entry.type === 'link' && entry.link !== 'inside';
  const icon = directory ? MOUNT_ENTRY_ICONS.directory : entry.type === 'file' ? MOUNT_ENTRY_ICONS.file : entry.type === 'link' ? (outside ? MOUNT_ENTRY_ICONS['link-out'] : MOUNT_ENTRY_ICONS.link) : MOUNT_ENTRY_ICONS.other;

  const activate = async (): Promise<void> => {
    if (directory) return onToggle();
    if (!opensFromRow(entry)) return;
    if (routeOf(entry.path) === 'code') return onFailure(await openFilePane({ kind: 'mount', mountId: mount.id }, entry.path));
    selectMountPath(mount.id, entry.path);
    const focused = await openSurface(mount.nodeId);
    onFailure(focused.ok ? undefined : focused.error.message);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    // The tree around the rows removes the focused node on Delete and Backspace; a row never does.
    if (event.key === 'Delete' || event.key === 'Backspace') event.stopPropagation();
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      void activate();
    }
  };
  const glyph = <Icon icon={icon.icon} size="sm" className="mount-entry-icon" />;
  return (
    <div
      className="mount-row"
      role="treeitem"
      tabIndex={0}
      aria-expanded={directory ? open : undefined}
      data-testid="mount-row"
      data-type={entry.type}
      data-path={entry.path}
      data-hidden={entry.hidden || undefined}
      data-outside={outside || undefined}
      title={plainText(entry.path)}
      style={{ paddingLeft: indent(depth) }}
      onClick={() => void activate()}
      onKeyDown={onKeyDown}
    >
      <span className="mount-twisty" aria-hidden="true">
        {directory ? <Icon icon={CONTROL_ICONS.disclosure} size="xs" className="mount-chevron" /> : null}
      </span>
      {outside ? (
        <Tooltip content="Points outside the mount">
          <span className="mount-link-out" role="img" aria-label="Points outside the mount" data-testid="mount-link-out">
            {glyph}
          </span>
        </Tooltip>
      ) : (
        glyph
      )}
      <span className="mount-name">{plainText(entry.name)}</span>
      {entry.type === 'link' && entry.link === 'dangling' ? <span className="mount-note">no target</span> : null}
      <IconButton
        className="mount-reveal"
        size="sm"
        label={NOTE_ICONS.reveal.label}
        icon={NOTE_ICONS.reveal.icon}
        data-testid="mount-reveal"
        onClick={(event) => {
          event.stopPropagation();
          void callCommand('mount_reveal', { mountId: mount.id, path: entry.path }).then((result) => onFailure(result.ok ? undefined : result.message));
        }}
      />
    </div>
  );
}

function Directory({ mount, path, depth, onFailure }: { readonly mount: Mount; readonly path: string; readonly depth: number; onFailure(message: string | undefined): void }) {
  const [listing, setListing] = useState<Listing>();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    let live = true;
    let ticket = 0;
    const load = async (): Promise<void> => {
      const mine = ++ticket;
      const result = await listDirectory(mount.id, path);
      if (!live || mine !== ticket) return;
      if (result.ok) {
        setListing(result.value);
        setFailed(undefined);
      } else setFailed(result.message);
    };
    void load();
    const off = api().subscribe((event) => {
      if ('mountId' in event && event.mountId === mount.id && ((event.type === 'mount.entries_changed' && event.directories.includes(path)) || event.type === 'mount.settings_changed')) void load();
    });
    return () => {
      live = false;
      off();
    };
  }, [mount.id, path]);

  if (failed !== undefined)
    return (
      <div className="mount-row mount-note-row" role="status" style={{ paddingLeft: indent(depth) }}>
        {plainText(failed)}
      </div>
    );
  if (listing === undefined) return null;
  const toggle = (entryPath: string): void =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(entryPath)) next.add(entryPath);
      return next;
    });
  return (
    <>
      {listing.entries.map((entry) => (
        <div key={entry.path} className="mount-entry" data-expanded={open.has(entry.path) || undefined}>
          <EntryRow mount={mount} entry={entry} depth={depth} open={open.has(entry.path)} onToggle={() => toggle(entry.path)} onFailure={onFailure} />
          {entry.type === 'directory' && open.has(entry.path) ? <Directory mount={mount} path={entry.path} depth={depth + 1} onFailure={onFailure} /> : null}
        </div>
      ))}
      {listing.truncated ? (
        <div className="mount-row mount-note-row" role="status" style={{ paddingLeft: indent(depth) }} data-testid="mount-truncated">
          More entries than are shown.
        </div>
      ) : null}
      {listing.entries.length === 0 && path === '' ? (
        <div className="mount-row mount-note-row" role="status" style={{ paddingLeft: indent(depth) }}>
          (empty)
        </div>
      ) : null}
    </>
  );
}

/**
 * The entries of a mount, drawn under its leaf like the agent rows under a session leaf (0044 section 3); they are not stored. A
 * directory loads when it opens and again when the app reports a change in it. A Markdown or text file opens in the note view of the
 * mount's leaf, a code file in the file pane; a link out of the mount shows its mark and never opens. `level` is the leaf's depth.
 */
export function MountRows({ mountId, level }: { readonly mountId: string; readonly level: number }) {
  const mount = useMount(mountId);
  const [failure, setFailure] = useState<string>();
  if (mount === undefined) return null;
  if (mount.state !== 'ok') {
    const text = mount.state === 'missing' ? 'Missing: nothing is at the mounted path.' : mount.state === 'moved' ? 'Moved: another folder is at the mounted path.' : 'Refused: this place cannot be mounted.';
    return (
      <div className="mount-rows" role="group" aria-label="Files">
        <div className="mount-row mount-state-row" role="status" data-testid="mount-state" data-state={mount.state} style={{ paddingLeft: indent(level + 1) }}>
          <span className="mount-name">{text}</span>
          <Button size="sm" data-testid="mount-relink" onClick={() => void callCommand('mount_relink', { mountId }).then((result) => setFailure(result.ok ? undefined : result.message))}>
            Re-link
          </Button>
        </div>
        {failure === undefined ? null : (
          <div className="mount-row mount-note-row" role="alert" style={{ paddingLeft: indent(level + 1) }}>
            {plainText(failure)}
          </div>
        )}
      </div>
    );
  }
  if (mount.kind === 'file') return null;
  return (
    <div className="mount-rows" role="group" aria-label="Files">
      <Directory mount={mount} path="" depth={level + 1} onFailure={setFailure} />
      {failure === undefined ? null : (
        <div className="mount-row mount-note-row" role="alert" data-testid="mount-failure" style={{ paddingLeft: indent(level + 1) }}>
          {plainText(failure)}
        </div>
      )}
    </div>
  );
}
