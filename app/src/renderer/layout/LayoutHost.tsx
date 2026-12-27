import { PaneBoundary } from './PaneBoundary';
import 'dockview-react/dist/styles/dockview.css';
import { DockviewReact, type DockviewApi, type IDockviewPanelProps } from 'dockview-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type MutableRefObject } from 'react';
import { cancelOpening, KEEP_KEYBOARD, keyboardAtClick, openingForEvent } from '../panes/openNode';
import { revealNode } from '../panes/openSurface';
import type { PaneProps } from '../panes/paneTypes';
import { api } from '../api';
import { PANE_COMPONENTS } from '../panes/paneComponents';
import { LockdirBanner } from '../panes/coord/LockdirBanner';
import { useFolderInboxTitles, useOpenInboxItem } from '../panes/inbox/useInbox';
import { PlaceholderPane } from '../panes/PlaceholderPane';
import { useTheme } from '../theme/themeContext';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Disclosure } from '../ui/Disclosure';
import { Notice } from '../ui/Notice';
import { dockTheme } from './dockTheme';
import { toDockview } from './dockviewAdapter';
import { arrangementToSave, fixedWidth, hidesHeader, knownAfter, resolveInputs, syncStep, titleOf } from './hostModel';
import { inboxInstanceId } from './inboxInstance';
import { LayoutContext, useLayoutContext } from './LayoutContext';
import { registerLayoutWriter } from './pendingLayout';
import { PaneVisibility } from '../panes/PaneVisibility';
import { PaneTab } from './PaneTab';
import { onShowSurface, surfaceInstanceIds } from './showSurface';
import { TitleBar } from './TitleBar';
import { useLayoutState, type LayoutViewState } from './useLayoutState';
import './dock-theme.css';
import './layout.css';

/** A pane component re-renders only when its own config or inputs change, not on every shared context update. */
const PaneComponent = memo(
  ({ Component, ...props }: PaneProps & { Component: ComponentType<PaneProps> }) => <Component {...props} />,
  (before, after) =>
    before.Component === after.Component &&
    before.instanceId === after.instanceId &&
    JSON.stringify([before.config, before.inputs]) === JSON.stringify([after.config, after.inputs]),
);

/** The body of one panel: the pane component of the instance, or a placeholder. */
function PaneBody({ params, api: panelApi }: IDockviewPanelProps<{ instanceId: string }>) {
  const { view, context } = useLayoutContext();
  const [visible, setVisible] = useState(panelApi.isVisible);
  useEffect(() => {
    setVisible(panelApi.isVisible);
    const subscription = panelApi.onDidVisibilityChange((event) => setVisible(event.isVisible));
    return () => subscription.dispose();
  }, [panelApi]);
  const { instanceId } = params;
  const instance = view.layout.instances[instanceId];
  const resolution = view.resolutions[instanceId];
  if (!instance) return null;

  const inputs = resolveInputs(instance.bindings, context);
  const Component = resolution?.status === 'ok' ? PANE_COMPONENTS[instance.type as keyof typeof PANE_COMPONENTS] : undefined;
  return (
    <PaneVisibility.Provider value={visible}><div className="pane-frame" data-instance-id={instanceId}>
      <PaneBoundary source={JSON.stringify([instance.type, instance.config, inputs])} title={titleOf(view.layout, instanceId)}>
      {Component ? (
        <PaneComponent key={instance.type} Component={Component} instanceId={instanceId} config={instance.config} inputs={inputs} />
      ) : (
        <PlaceholderPane
          type={instance.type}
          reason={resolution?.reason ?? (resolution?.status === 'ok' ? 'no renderer' : 'unknown')}
          message={resolution?.message ?? `no view for ${instance.type}`}
        />
      )}
      </PaneBoundary>
    </div></PaneVisibility.Provider>
  );
}

const COMPONENTS = { pane: PaneBody };

/** Hides the header of edge groups such as the rail and holds fixed-width groups at their width. */
function dressEdgeGroups(engine: DockviewApi, view: LayoutViewState): void {
  for (const group of engine.groups) {
    const types = group.panels.map((panel) => view.layout.instances[panel.id]?.type ?? '');
    group.header.hidden = hidesHeader(types);
    const width = fixedWidth(types);
    if (width !== undefined) group.api.setConstraints({ minimumWidth: width, maximumWidth: width });
  }
}

/**
 * The engine follows the stored layout for its panels and arrangement, and `titled` (the layout with the derived titles, such as the
 * current name of a folder inbox's folder) for the panel titles. Dockview gives a panel's title to its tab element as the accessible
 * name, so a title change goes to the panel through `setTitle`: no rebuild, and no arrangement to save.
 */
function DockEngine({ view, titled, dock, refresh }: { refresh(): Promise<void>; view: LayoutViewState; titled: LayoutViewState['layout']; dock: MutableRefObject<DockviewApi | null> }) {
  const latest = useRef(view);
  latest.current = view;
  const loading = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The revisions of the shown layout whose document the engine has taken in: the last one it showed and the ones its own saves
  // made (see `syncStep`). The reply of a save reaches the window before the layout that its event makes the window read again.
  const known = useRef<{ layoutId: string; revisions: Set<number> }>({ layoutId: '', revisions: new Set() });

  const loadedId = useRef<string | undefined>(undefined);
  const savedRevisions = useRef(new Map<string, number>());
  const inFlight = useRef<string | undefined>(undefined);
  const waiting = useRef(new Map<string, { view: LayoutViewState; arrangement: NonNullable<ReturnType<typeof arrangementToSave>> }>());
  const writing = useRef<Promise<void> | undefined>(undefined);
  const [saveError, setSaveError] = useState<string>();
  const flushSave = useCallback((): Promise<void> => {
    clearTimeout(timer.current);
    if (writing.current) return writing.current.then(() => flushSave());
    if (waiting.current.size === 0) return Promise.resolve();
    const write = async (): Promise<void> => {
      let failure: string | undefined;
      for (const queued of [...waiting.current.values()]) {
        let revision = Math.max(queued.view.revision, savedRevisions.current.get(queued.view.layoutId) ?? 0);
        inFlight.current = queued.view.layoutId;
        if (known.current.layoutId === queued.view.layoutId) revision = Math.max(revision, ...known.current.revisions);
        const result = await api().invoke<{ changed: boolean; revision: number }>('layout_apply', {
          layoutId: queued.view.layoutId, expectedRevision: revision,
          patch: [{ op: 'replace', path: '/arrangement', value: queued.arrangement }],
        });
        inFlight.current = undefined;
        if (result.ok) {
          savedRevisions.current.set(queued.view.layoutId, result.value.revision);
          if (waiting.current.get(queued.view.layoutId) === queued) waiting.current.delete(queued.view.layoutId);
          if (known.current.layoutId === queued.view.layoutId) known.current.revisions.add(result.value.revision);
        } else if ((result.error.details as { currentRevision?: number } | undefined)?.currentRevision !== undefined) {
          if (waiting.current.get(queued.view.layoutId) === queued) waiting.current.delete(queued.view.layoutId);
          failure = 'The layout changed elsewhere. Use the current layout to continue.';
        } else {
          if (result.error.code === 'not_found' && waiting.current.get(queued.view.layoutId) === queued) waiting.current.delete(queued.view.layoutId);
          failure = result.error.message;
        }
      }
      setSaveError(failure);
    };
    writing.current = write().finally(() => { writing.current = undefined; });
    return writing.current;
  }, []);
  const scheduleSave = useCallback(() => {
    const engine = dock.current;
    const current = latest.current;
    if (!engine || current.readOnly) return;
    const arrangement = arrangementToSave(engine.toJSON(), current.layout);
    if (!arrangement && inFlight.current !== current.layoutId) { waiting.current.delete(current.layoutId); return; }
    waiting.current.set(current.layoutId, { view: current, arrangement: arrangement ?? current.layout.arrangement });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flushSave(); }, 300);
  }, [dock, flushSave]);
  useEffect(() => registerLayoutWriter(flushSave), [flushSave]);

  const sync = useCallback(() => {
    const engine = dock.current;
    if (!engine) return;
    const current = view;
    // Revisions count per layout. Waiting saves retain the id of the layout they belong to.
    if (known.current.layoutId !== current.layoutId) known.current = { layoutId: current.layoutId, revisions: new Set() };
    const titleFor = (id: string): string => titleOf(titled, id);
    const sameLayout = loadedId.current === current.layoutId;
    const step = !sameLayout ? 'rebuild' : syncStep(engine.toJSON(), current.layout, current.revision, known.current.revisions);
    known.current.revisions = knownAfter(step, current.revision, known.current.revisions);
    if (step !== 'rebuild') {
      if (step === 'ahead') scheduleSave();
      for (const panel of engine.panels) if (panel.title !== titleFor(panel.id)) panel.api.setTitle(titleFor(panel.id));
      return;
    }
    if (known.current.layoutId === current.layoutId) waiting.current.delete(current.layoutId);
    setSaveError(undefined);
    void flushSave();
    loading.current = true;
    engine.fromJSON(toDockview(current.layout, titleFor), { reuseExistingPanels: sameLayout });
    loadedId.current = current.layoutId;
    dressEdgeGroups(engine, current);
    setTimeout(() => {
      loading.current = false;
    }, 0);
  }, [view, titled, scheduleSave, flushSave]);

  useEffect(sync, [sync]);

  const onReady = useCallback(
    (event: { api: DockviewApi }) => {
      dock.current = event.api;
      sync();
      event.api.onDidLayoutChange(() => {
        if (!loading.current) scheduleSave();
      });
    },
    [sync, scheduleSave],
  );

  useEffect(() => () => { void flushSave(); }, [flushSave]);

  const { resolved } = useTheme();

  return (
    <>
      {saveError ? <Banner tone="danger" message={saveError} actions={waiting.current.size > 0 ? <Button onClick={() => { void flushSave(); }}>Retry saving layout</Button> : <Button onClick={() => { setSaveError(undefined); void refresh(); }}>Use current layout</Button>} /> : null}
      <DockviewReact
        className="dock"
        components={COMPONENTS}
        defaultTabComponent={PaneTab}
        onReady={onReady}
        theme={dockTheme(resolved.scheme)}
        disableFloatingGroups
      />
    </>
  );
}

function Notices({ view }: { view: LayoutViewState }) {
  /** The newest dismissed change of each layout: revisions count per layout. */
  const [dismissed, setDismissed] = useState<Readonly<Record<string, number>>>({});
  const [errorHidden, setErrorHidden] = useState(false);
  const [refusedUndo, setRefusedUndo] = useState<{ readonly layoutId: string; readonly revision: number; readonly reason: string } | undefined>();
  const issueKey = JSON.stringify(view.fileIssues);
  useEffect(() => setErrorHidden(false), [issueKey]);
  const change = view.lastChange;
  const undo = async (revision: number): Promise<void> => {
    const { layoutId } = view;
    const result = await api().invoke('layout_undo', { layoutId });
    setRefusedUndo(result.ok ? undefined : { layoutId, revision, reason: result.error.message });
  };
  const showChange = change !== undefined && (change.source === 'mcp' || change.source === 'file') && change.revision > (dismissed[view.layoutId] ?? 0);
  return (
    <>
      <LockdirBanner />
      {view.fileIssues.length > 0 && !errorHidden && (
        <Banner
          className="layout-notice"
          tone="danger"
          data-testid="layout-error"
          data-capture-float=""
          message={
            <>
              <strong>The layout file is invalid. The previous layout stays and the file is untouched.</strong>
              <Disclosure label="Show what is wrong">
                <ul>
                  {view.fileIssues.map((issue, index) => (
                    <li key={index}>
                      <code>{issue.path || '/'}</code> {issue.message}
                    </li>
                  ))}
                </ul>
              </Disclosure>
            </>
          }
          actions={
            <Button size="sm" data-testid="layout-error-dismiss" onClick={() => setErrorHidden(true)}>
              Dismiss
            </Button>
          }
        />
      )}
      {showChange && (
        <Banner
          className="layout-notice"
          tone="info"
          data-testid="layout-change"
          data-capture-float=""
          message={
            <>
              <strong>{change.source === 'mcp' ? 'An agent changed the layout' : 'The layout file changed'}</strong>
              <ul>
                {change.summary.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
              {refusedUndo?.layoutId === view.layoutId && refusedUndo.revision === change.revision && (
                <Notice tone="warning" role="alert" data-testid="layout-undo-refused">
                  The change stays, the undo was refused: {refusedUndo.reason}
                </Notice>
              )}
            </>
          }
          actions={
            <>
              <Button size="sm" data-testid="layout-change-undo" onClick={() => void undo(change.revision)}>
                Undo
              </Button>
              <Button size="sm" variant="quiet" onClick={() => setDismissed((earlier) => ({ ...earlier, [view.layoutId]: change.revision }))}>
                Dismiss
              </Button>
            </>
          }
        />
      )}
    </>
  );
}

/** The window: the title bar, notices and the layout engine that shows the panes of the active layout. */
export function LayoutHost() {
  const { view, context, refresh } = useLayoutState();
  const value = useMemo(() => (view ? { view, context } : undefined), [view, context]);
  const dock = useRef<DockviewApi | null>(null);
  useOpenInboxItem(dock, value?.view.layout);
  const current = value?.view.layout;
  useEffect(
    () =>
      onShowSurface(() => {
        if (current !== undefined) for (const id of surfaceInstanceIds(current)) dock.current?.getPanel(id)?.api.setActive();
      }),
    [current],
  );
  useEffect(() => {
    const stop = api().subscribe((event) => {
      if (event.type !== 'ui.focus_node') return;
      const ticket = openingForEvent(event);
      if (event.userRequested) void revealNode(event.nodeId, event.keepKeyboard ? KEEP_KEYBOARD : keyboardAtClick(), ticket);
    });
    return () => { cancelOpening(); stop(); };
  }, []);
  const tabLayout = useFolderInboxTitles(value?.view.layout);
  // The tabs and pane bodies read the derived titles from the context. The engine keeps the stored layout and takes only the titles of
  // the derived one, so a rename does not rebuild the dock.
  const shown = useMemo(() => (value && tabLayout ? { ...value, view: { ...value.view, layout: tabLayout } } : undefined), [value, tabLayout]);
  if (!value || !shown) return <div className="layout-host" />;
  const inbox = inboxInstanceId(value.view.layout);
  const showInbox = inbox === undefined ? undefined : () => dock.current?.getPanel(inbox)?.api.setActive();
  return (
    <LayoutContext.Provider value={shown}>
      <div className="layout-host" data-layout-id={value.view.layoutId} data-revision={value.view.revision}>
        <TitleBar view={value.view} onShowInbox={showInbox} />
        <Notices view={value.view} />
        <div className="dock-wrap">
          <DockEngine refresh={refresh} view={value.view} titled={shown.view.layout} dock={dock} />
        </div>
      </div>
    </LayoutContext.Provider>
  );
}
