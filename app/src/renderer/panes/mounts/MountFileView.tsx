import { useMemo, useState } from 'react';
import { lineEndingOf } from '../../../core/editor/lineEndings';
import type { Mount } from '../../../core/mounts/types';
import type { LeafNode } from '../../../core/tree/types';
import { MIXED_LINE_ENDINGS_TEXT } from '../../editor/modelText';
import { fileModelUri } from '../../editor/modelUris';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { EmptyState } from '../../ui/EmptyState';
import { IconButton } from '../../ui/IconButton';
import { MOUNT_ENTRY_ICONS, NOTE_ICONS, SURFACE_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Table, TableBody, TableCell, TableRow } from '../../ui/Table';
import { openFilePane } from '../files/openFilePane';
import { compareModelUri } from '../files/filePaneModel';
import { callCommand } from '../notes/commandCall';
import { ConflictBar } from '../notes/ConflictBanner';
import { DocumentBody, type DocumentView } from '../notes/DocumentBody';
import { dirtyOf } from '../notes/documentBuffer';
import { plainText } from '../review/plainText';
import { baseName, formatOf, refusalText, routeOf } from './mountModel';
import { MountSettings } from './MountSettings';
import { useMount, useMountSelection } from './useMount';
import { useMountFile } from './useMountFile';
import './mounts.css';

/** The place where a mounted file is named on screen: the path inside the mount, or the title of a mount of one file. */
const labelOf = (mount: Mount, path: string): string => (path === '' ? mount.title : path);

function Metadata({ mount, path, reason, message }: { readonly mount: Mount; readonly path: string; readonly reason: string | undefined; readonly message: string }) {
  const [failure, setFailure] = useState<string>();
  return (
    <div className="mount-meta" data-testid="mount-meta" data-reason={reason}>
      <EmptyState icon={MOUNT_ENTRY_ICONS.other.icon} title="This file does not open here" help={refusalText(reason, plainText(message))} />
      <Table>
        <TableBody>
          <TableRow>
            <TableCell>Name</TableCell>
            <TableCell data-testid="mount-meta-name">{plainText(baseName(labelOf(mount, path)))}</TableCell>
          </TableRow>
          <TableRow>
            <TableCell>Path</TableCell>
            <TableCell>{plainText(labelOf(mount, path))}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <div>
        <Button
          icon={NOTE_ICONS.reveal.icon}
          data-testid="mount-meta-reveal"
          onClick={() => void callCommand('mount_reveal', { mountId: mount.id, path }).then((result) => setFailure(result.ok ? undefined : result.message))}
        >
          Reveal in Finder
        </Button>
      </div>
      {failure === undefined ? null : <Notice tone="danger">{plainText(failure)}</Notice>}
    </div>
  );
}

function TextFile({ mount, path, parentId }: { readonly mount: Mount; readonly path: string; readonly parentId: string }) {
  const writable = mount.mode === 'read_write';
  const file = useMountFile(mount.id, path, writable, labelOf(mount, path));
  const format = formatOf(path === '' ? mount.givenPath : path);
  const [view, setView] = useState<DocumentView>(writable ? 'source' : 'preview');
  const [outline, setOutline] = useState(false);
  const { state } = file;
  const root = { kind: 'mount', mountId: mount.id } as const;
  // Typing gives all lines one line ending, so a changed text needs no look.
  const mixed = useMemo(() => !dirtyOf(state) && lineEndingOf(state.buffer) === 'mixed', [state]);

  if (state.status === 'loading')
    return (
      <p className="note-muted note-pad" role="status" data-testid="mount-file-loading">
        Loading…
      </p>
    );
  if (state.status === 'failed') return <Metadata mount={mount} path={path} reason={file.refusal?.reason} message={file.refusal?.message ?? state.message ?? ''} />;

  return (
    <div className="mount-view-body" data-testid="mount-file" data-path={path} data-mode={writable ? 'edit' : 'read'}>
      <div className="mount-view-head">
        <span className="mount-view-path" data-testid="mount-file-name">
          {plainText(labelOf(mount, path))}
        </span>
        {writable && !mixed ? null : <Chip label="Read-only" data-testid="mount-file-readonly" />}
        {dirtyOf(state) ? <Chip tone="warning" label="Unsaved changes" data-testid="mount-file-dirty" /> : null}
        {format === 'markdown' ? (
          <SegmentedControl
            aria-label="File view"
            value={view}
            onValueChange={(value) => setView(value as DocumentView)}
            segments={[
              { value: 'source', label: 'Source', testId: 'note-view-source' },
              { value: 'split', label: 'Split', testId: 'note-view-split' },
              { value: 'preview', label: 'Preview', testId: 'note-view-preview' },
            ]}
          />
        ) : null}
        {format === 'markdown' ? <IconButton label={NOTE_ICONS.outline.label} icon={NOTE_ICONS.outline.icon} aria-pressed={outline} data-testid="note-outline-toggle" onClick={() => setOutline(!outline)} /> : null}
        <Button size="sm" variant="primary" disabled={!writable || !dirtyOf(state) || state.saving} loading={state.saving} data-testid="mount-file-save" onClick={() => void file.save()}>
          Save
        </Button>
      </div>
      {state.conflict === undefined ? null : (
        <ConflictBar uri={fileModelUri(root, path)} compareUri={compareModelUri(root, path)} language={format === 'markdown' ? 'markdown' : 'plaintext'} fromDisk theirs={state.conflict.theirs} mine={state.buffer} onReload={file.reload} onKeepMine={file.keepMine} />
      )}
      {!writable && dirtyOf(state) ? (
        <Notice tone="warning" data-testid="mount-file-unsaved-readonly">
          This mount is read-only now, so your changes cannot be saved. They stay in the editor, and Save works again when the mount is read-write.
        </Notice>
      ) : null}
      {writable && mixed ? (
        <Notice tone="info" data-testid="mount-file-line-endings">
          {MIXED_LINE_ENDINGS_TEXT}
        </Notice>
      ) : null}
      {state.message === undefined ? null : (
        <Notice tone="danger" data-testid="mount-file-message">
          {plainText(state.message)}
        </Notice>
      )}
      <DocumentBody
        id={`${mount.id}:${path}`}
        uri={fileModelUri(root, path)}
        format={format}
        value={state.buffer}
        readOnly={!writable || mixed}
        view={view}
        showOutline={outline}
        folderId={parentId}
        onChange={file.edit}
        onSaveNow={() => void file.save()}
      />
    </div>
  );
}

/**
 * The view of a mount leaf and of a mounted file (0044 section 4.11). A Markdown or text file shows with the note components,
 * rendered and read-only in a read-only mount, editable with an explicit save in a read-write mount; a code file opens in the file
 * pane of 0047; a file that does not open as text shows its metadata with "Reveal in Finder". `path` names the file; without it the
 * file the user picked in the tree rows is shown, and a mount of one file shows that file.
 */
export function MountFileView({ node, path }: { readonly node: LeafNode; readonly path?: string }) {
  const mount = useMount(node.surfaceId);
  const picked = useMountSelection(node.surfaceId);
  const [failure, setFailure] = useState<string>();
  if (mount === undefined)
    return (
      <p className="note-muted note-pad" role="status">
        Loading…
      </p>
    );
  const chosen = path ?? picked ?? (mount.kind === 'file' ? '' : undefined);
  const head = (
    <div className="mount-view-head">
      <span className="mount-view-path" data-testid="mount-title">
        {plainText(mount.title)}
      </span>
      <MountSettings mountId={mount.id} />
      <IconButton label={NOTE_ICONS.reveal.label} icon={NOTE_ICONS.reveal.icon} data-testid="mount-reveal-root" onClick={() => void callCommand('mount_reveal', { mountId: mount.id, path: '' })} />
    </div>
  );
  let body;
  if (mount.state !== 'ok') {
    body = (
      <EmptyState
        data-testid="mount-unavailable"
        icon={SURFACE_ICONS.mount.icon}
        title={mount.state === 'missing' ? 'Nothing is at the mounted path' : mount.state === 'moved' ? 'Another folder is at the mounted path' : 'This place cannot be mounted'}
        help="Re-link points the mount at the place you choose."
        action={
          <Button data-testid="mount-relink-view" onClick={() => void callCommand('mount_relink', { mountId: mount.id }).then((result) => setFailure(result.ok ? undefined : result.message))}>
            Re-link
          </Button>
        }
      />
    );
  } else if (chosen === undefined) {
    body = <EmptyState data-testid="mount-pick" icon={SURFACE_ICONS.mount.icon} title="Pick a file" help="The files of this mount are listed under it in the tree." />;
  } else if (routeOf(chosen === '' ? mount.givenPath : chosen) === 'code') {
    body = (
      <EmptyState
        data-testid="mount-code"
        icon={MOUNT_ENTRY_ICONS.file.icon}
        title={plainText(baseName(labelOf(mount, chosen)))}
        help="Code files open in the file pane."
        action={
          <Button variant="primary" data-testid="mount-open-pane" onClick={() => void openFilePane({ kind: 'mount', mountId: mount.id }, chosen).then(setFailure)}>
            Open in the file pane
          </Button>
        }
      />
    );
  } else {
    body = <TextFile key={`${mount.id}:${chosen}`} mount={mount} path={chosen} parentId={node.parentId ?? ''} />;
  }
  return (
    <div className="mount-view" data-testid="mount-view" data-mount={mount.id}>
      {head}
      {failure === undefined ? null : (
        <Notice tone="danger" data-testid="mount-view-failure">
          {plainText(failure)}
        </Notice>
      )}
      {body}
    </div>
  );
}
