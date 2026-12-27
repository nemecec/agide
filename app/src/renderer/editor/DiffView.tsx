import { useEffect, useRef, useState, type ReactElement } from 'react';
import { subscribeTheme, themeSnapshot } from '../theme/themeContext';
import { selectionOf, toModelDecorations } from './decorations';
import { diffEditorOptions, monoFontOf } from './editorConfig';
import { useEditorHost, type EditorHost } from './editorHost';
import { replaceText, showsText } from './modelText';
import './editor.css';
import { refusalOf, useSlotRetry, type Refusal } from './useSlotRetry';
import { ViewZoneHost, type ZoneTargets } from './ViewZoneHost';
import type { DecorationSpec, DiffSide, DiffViewHandle, DiffViewProps, LineRange, VisibleRanges, ZoneSpec } from './types';
import type { editor } from 'monaco-editor/editor/editor.api.js';

const NO_DECORATIONS: readonly DecorationSpec[] = [];
const NO_ZONES: readonly ZoneSpec[] = [];

const rangesOf = (target: editor.ICodeEditor): LineRange[] => target.getVisibleRanges().map((range) => ({ startLine: range.startLineNumber, endLine: range.endLineNumber }));

/** Keeps the text of a model that another editor may share equal to what the owner passes; both sides of a diff are read-only. */
function syncText(model: editor.ITextModel | undefined, side: DiffSide): void {
  if (model !== undefined && !showsText(model, side.text)) replaceText(model, side.text);
}

function createOptions(host: EditorHost, props: DiffViewProps) {
  return diffEditorOptions({
    settings: host.settings,
    purpose: props.purpose,
    sideBySide: props.renderSideBySide,
    collapseUnchanged: props.collapseUnchanged,
    ignoreTrimWhitespace: props.ignoreTrimWhitespace,
    fontFamily: monoFontOf(themeSnapshot().resolved.tokens),
  });
}

/**
 * Monaco's diff editor on two models (0047 sections 5.2 and 5.7): the review's file diff, the proposal view and the compare
 * view. Both sides are read-only. The owner gets the lines each side shows through `onVisibleRangesChange` and the handle;
 * decorations and zones go to the side they name.
 */
export function DiffView(props: DiffViewProps): ReactElement {
  const { host, error: loadError } = useEditorHost();
  const container = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [mounted, setMounted] = useState<editor.IStandaloneDiffEditor>();
  const [refusal, setRefusal] = useState<Refusal>();
  const [zoneTargets, setZoneTargets] = useState<ZoneTargets>();
  const slotAttempt = useSlotRetry(host?.models, refusal?.retry === true);
  const gone = useRef(new WeakSet<object>());
  const generation = useRef(0);
  const originalUri = props.original.uri;
  const modifiedUri = props.modified.uri;

  useEffect(() => {
    const element = container.current;
    if (host === undefined || element === null) return;
    const created = host.monaco.editor.createDiffEditor(element, createOptions(host, latest.current) as editor.IStandaloneDiffEditorConstructionOptions);
    let disposed = false;
    let last = '';
    const report = (): void => {
      if (disposed) return;
      const ranges: VisibleRanges = { original: rangesOf(created.getOriginalEditor()), modified: rangesOf(created.getModifiedEditor()) };
      const key = JSON.stringify(ranges);
      if (key === last) return;
      last = key;
      latest.current.onVisibleRangesChange?.(ranges);
    };
    const sides = [created.getOriginalEditor(), created.getModifiedEditor()];
    const listeners = [created.onDidUpdateDiff(report), ...sides.flatMap((side) => [side.onDidScrollChange(report), side.onDidLayoutChange(report), side.onDidChangeHiddenAreas(report)])];
    const stopFont = subscribeTheme(() => created.updateOptions({ fontFamily: monoFontOf(themeSnapshot().resolved.tokens) }));
    const editorOf = (side: 'original' | 'modified'): editor.ICodeEditor => (side === 'original' ? created.getOriginalEditor() : created.getModifiedEditor());
    const handle: DiffViewHandle = {
      focus: () => void (!disposed && created.getModifiedEditor().focus()),
      revealLine: (side, line, where = 'centre') => {
        if (disposed) return;
        if (where === 'top') editorOf(side).revealLineNearTop(line);
        else editorOf(side).revealLineInCenter(line);
      },
      visibleRanges: () => (disposed ? { original: [], modified: [] } : { original: rangesOf(created.getOriginalEditor()), modified: rangesOf(created.getModifiedEditor()) }),
      selection: (side) => (disposed ? undefined : selectionOf(editorOf(side).getSelection())),
      openAccessibleDiff: () => void (!disposed && created.accessibleDiffViewerNext()),
    };
    setMounted(created);
    latest.current.onReady?.(handle);
    return () => {
      disposed = true;
      gone.current.add(created);
      stopFont();
      for (const listener of listeners) listener.dispose();
      created.dispose();
      setMounted(undefined);
    };
  }, [host]);

  // The diff editor stays when a side moves to another URI, such as the next file of a review: only the pair of models changes.
  useEffect(() => {
    if (mounted === undefined || host === undefined) return;
    const { models } = host;
    const first = latest.current;
    let original: ReturnType<typeof models.acquire>;
    try {
      models.assertRoom([originalUri, modifiedUri]);
      original = models.acquire(originalUri, { text: first.original.text, language: first.original.language });
    } catch (error) {
      setRefusal(refusalOf(error));
      return;
    }
    let modified: ReturnType<typeof models.acquire>;
    try {
      modified = models.acquire(modifiedUri, { text: first.modified.text, language: first.modified.language });
    } catch (error) {
      original.holder.release();
      setRefusal(refusalOf(error));
      return;
    }
    setRefusal(undefined);
    mounted.setModel({ original: original.model, modified: modified.model });
    // A view zone needs a model, and Monaco drops the zones of a model that goes: the zones are drawn once the pair is set and again for the next pair.
    generation.current += 1;
    setZoneTargets({ original: mounted.getOriginalEditor(), modified: mounted.getModifiedEditor(), generation: generation.current });
    return () => {
      setZoneTargets(undefined);
      if (!gone.current.has(mounted)) mounted.setModel(null);
      modified.holder.release();
      original.holder.release();
    };
  }, [mounted, host, originalUri, modifiedUri, slotAttempt]);

  useEffect(() => {
    if (mounted === undefined || host === undefined) return;
    mounted.updateOptions(createOptions(host, props) as editor.IDiffEditorOptions);
  }, [mounted, host, props.purpose, props.renderSideBySide, props.collapseUnchanged, props.ignoreTrimWhitespace]);

  useEffect(() => {
    const model = mounted?.getModel();
    syncText(model?.original, props.original);
    syncText(model?.modified, props.modified);
  }, [mounted, props.original.text, props.modified.text]);

  // Monaco drops the decorations of an editor whose model changes, so they are drawn again whenever the pair of models is set.
  const originalDecorations = props.originalDecorations ?? NO_DECORATIONS;
  const modifiedDecorations = props.modifiedDecorations ?? NO_DECORATIONS;
  useEffect(() => {
    if (mounted === undefined || zoneTargets === undefined) return;
    const collection = mounted.getOriginalEditor().createDecorationsCollection(toModelDecorations(originalDecorations) as editor.IModelDeltaDecoration[]);
    return () => collection.clear();
  }, [mounted, zoneTargets, originalDecorations]);
  useEffect(() => {
    if (mounted === undefined || zoneTargets === undefined) return;
    const collection = mounted.getModifiedEditor().createDecorationsCollection(toModelDecorations(modifiedDecorations) as editor.IModelDeltaDecoration[]);
    return () => collection.clear();
  }, [mounted, zoneTargets, modifiedDecorations]);

  const message = loadError ?? refusal?.message;
  return (
    <>
      <div ref={container} className="agide-editor" data-testid="diff-view" />
      {message === undefined ? null : (
        <div role="alert" className="agide-editor-error">
          {message}
        </div>
      )}
      <ViewZoneHost zones={props.zones ?? NO_ZONES} targets={zoneTargets} />
    </>
  );
}
