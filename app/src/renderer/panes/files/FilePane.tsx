import { onPaneOpen } from '../paneOpenRequests';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState } from '../../ui/EmptyState';
import { IconButton } from '../../ui/IconButton';
import { Button } from '../../ui/Button';
import { Banner } from '../../ui/Banner';
import { MOUNT_ENTRY_ICONS } from '../../ui/icons';
import { plainText } from '../review/plainText';
import { getEditorSettings } from '../review/reviewApi';
import { changeLayout } from '../../layout/changeLayout';
import type { PaneProps } from '../paneTypes';
import { readFilePaneConfig, type FilePaneConfig } from './fileConfig';
import { FileBrowser } from './FileBrowser';
import { baseNameOf, directoryOf, entryOfPath, rootLabel } from './filePaneModel';
import { OpenFile } from './OpenFile';
import { useDirectory } from './useDirectory';
import { forgetUnsavedFile, leftPanes, type LeftPane } from './useOpenFile';
import './filePane.css';

/**
 * The `agide/file` pane (0047 section 5.1): the file browser of a root and the editor of one file on `CodeEditor`, with the
 * banners of `FileBanners`. Its config is read with `readFilePaneConfig`. The pane opens on the file of its config, or on the
 * browser of the root. A file with unsaved changes is not left without asking, and its text outlives the pane, which opens on it when it is mounted again; names and paths are agent text and show escaped.
 */
export function FilePane({ instanceId, config }: PaneProps) {
  const requested = readFilePaneConfig(config);
  const discard = useRef<() => void>(() => undefined);
  const { path: configured } = requested;
  const request = JSON.stringify(requested);
  const [left] = useState(() => leftPanes.get(instanceId));
  const [root, setRoot] = useState(left?.root ?? requested.root);
  const [path, setPath] = useState<string | undefined>(left?.path ?? configured);
  const [directory, setDirectory] = useState(path === undefined ? '' : directoryOf(path));
  const [showHidden, setShowHidden] = useState(false);
  const [browserShown, setBrowserShown] = useState(true);
  const [pending, setPending] = useState<FilePaneConfig | undefined>(left?.pending);
  const [wordWrap, setWordWrap] = useState<'on' | 'off'>('off');
  const dirty = useRef(left !== undefined);
  const rootKey = root === undefined ? '' : JSON.stringify(root);
  const requestedRootKey = requested.root === undefined ? '' : JSON.stringify(requested.root);
  const shown = useRef<LeftPane | undefined>(undefined);
  // The config that the pane follows or asks about; the dock can mount the next pane before this one shows its question.
  const [answered, setAnswered] = useState(left?.request ?? request);
  shown.current = root === undefined || path === undefined ? undefined : { request: answered, root, path, pending };

  // The dock can mount the new pane before it unmounts the old one, so what the pane shows is noted while it has unsaved text.
  const note = useCallback(() => {
    if (dirty.current && shown.current !== undefined) leftPanes.set(instanceId, shown.current);
    else leftPanes.delete(instanceId);
  }, [instanceId]);
  useEffect(note, [note, answered, rootKey, path, pending]);

  const requestOpen = useCallback((next: FilePaneConfig) => {
    if (JSON.stringify(root) === JSON.stringify(next.root) && path === next.path) { setPending(undefined); return; }
    if (dirty.current) setPending(next);
    else {
      setRoot(next.root);
      setPath(next.path);
      setDirectory(next.path === undefined ? '' : directoryOf(next.path));
      setPending(undefined);
    }
  }, [root, path]);

  useEffect(() => {
    if (answered === request) return;
    setAnswered(request);
    requestOpen(requested);
  }, [request, answered, requestOpen]);
  useEffect(() => onPaneOpen(instanceId, (request) => requestOpen(readFilePaneConfig(request))), [instanceId, requestOpen]);

  useEffect(() => {
    let live = true;
    void getEditorSettings().then((result) => {
      if (live && result.ok && result.value?.editor?.wordWrapCode === 'on') setWordWrap('on');
    });
    return () => {
      live = false;
    };
  }, []);

  const listing = useDirectory(root, directory, showHidden);
  const onDirtyChange = useCallback((value: boolean) => {
    dirty.current = value;
    note();
  }, [note]);

  const openFile = useCallback(
    (next: string) => {
      if (next === path) return;
      if (dirty.current) setPending({ ...(root === undefined ? {} : { root }), path: next });
      else {
        setPath(next);
        setDirectory(directoryOf(next));
      }
    },
    [rootKey, path],
  );

  const shell = (children: ReactNode) => (
    <section className="file-pane" data-testid="file-pane" data-instance={instanceId} aria-label="Files">
      {children}
    </section>
  );
  if (root === undefined) return shell(<EmptyState icon={MOUNT_ENTRY_ICONS.directory.icon} title="No folder selected" help="Open files from an agent's menu in the tree." />);

  const stay = (): void => {
    setPending(undefined);
    if (rootKey === requestedRootKey && configured === path) return;
    // The layout names the file that stays open, so the next request for the other file is a change again and asks again.
    void changeLayout(() => [{ op: 'replace', path: `/instances/${instanceId}/config`, value: { root, path } }], '');
  };
  const leave = (next: FilePaneConfig): void => {
    if (path !== undefined) forgetUnsavedFile(root, path);
    discard.current();
    dirty.current = false;
    setPending(undefined);
    setRoot(next.root);
    setPath(next.path);
    setDirectory(next.path === undefined ? '' : directoryOf(next.path));
  };

  return shell(
    <>
      <div className="file-pane-head">
        <IconButton
          label={browserShown ? 'Hide the file list' : 'Show the file list'}
          icon={MOUNT_ENTRY_ICONS.directory.icon}
          size="sm"
          aria-pressed={browserShown}
          onClick={() => setBrowserShown((shown) => !shown)}
          data-testid="file-toggle-browser"
        />
        <span className="file-pane-root" data-testid="file-root">
          {rootLabel(root)}
        </span>
      </div>
      {pending === undefined ? null : (
        <Banner
          tone="warning"
          data-testid="file-leave"
          message={`You have unsaved changes in ${plainText(baseNameOf(path ?? ''))}. Open ${pending.path === undefined ? (pending.root === undefined ? 'the file browser' : plainText(rootLabel(pending.root))) : plainText(baseNameOf(pending.path))} and lose them?`}
          actions={
            <>
              <Button size="sm" onClick={stay} data-testid="file-leave-keep">
                Keep editing
              </Button>
              <Button size="sm" variant="danger" onClick={() => leave(pending)} data-testid="file-leave-discard">
                Discard and open
              </Button>
            </>
          }
        />
      )}
      <div className="file-pane-body">
        {browserShown ? (
          <aside className="file-pane-side">
            <FileBrowser
              root={root}
              directory={directory}
              entries={listing.entries}
              showHidden={showHidden}
              {...(path === undefined ? {} : { selected: path })}
              status={listing.status}
              {...(listing.status === 'error' ? { message: listing.message } : {})}
              truncated={listing.truncated}
              onOpenFile={openFile}
              onOpenDirectory={setDirectory}
              onShowHidden={setShowHidden}
              onRefresh={listing.reload}
            />
          </aside>
        ) : null}
        <div className="file-pane-main">
          {path === undefined ? (
            <EmptyState icon={MOUNT_ENTRY_ICONS.file.icon} title="Choose a file" help="Pick a file in the list to read or edit it." />
          ) : (
            <OpenFile key={`${rootKey}:${path}`} root={root} path={path} entry={entryOfPath(listing.entries, path)} wordWrap={wordWrap} onDirtyChange={onDirtyChange} onDiscardReady={(action) => { discard.current = action; }} />
          )}
        </div>
      </div>
    </>,
  );
}
