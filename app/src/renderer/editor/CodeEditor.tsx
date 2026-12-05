import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { flushSync } from 'react-dom';
import { subscribeTheme, themeSnapshot } from '../theme/themeContext';
import { selectionOf, toModelDecorations } from './decorations';
import { codeEditorOptions, monoFontOf } from './editorConfig';
import { useEditorHost } from './editorHost';
import './editor.css';
import { refusalOf, useSlotRetry, type Refusal } from './useSlotRetry';
import { ViewZoneHost, type ZoneTargets } from './ViewZoneHost';
import type { CodeEditorHandle, CodeEditorProps, DecorationSpec, ZoneSpec } from './types';
import type { editor } from 'monaco-editor/editor/editor.api.js';

const NO_DECORATIONS: readonly DecorationSpec[] = [];
const NO_ZONES: readonly ZoneSpec[] = [];

/**
 * One Monaco editor on a model (0047 section 5.2), for files and notes. The panes pass a model URI, the text and the language
 * and receive the changes through `onChange`. Monaco loads when the first editor mounts; the editor, its model lease, its
 * listeners, decorations and zones are released when the component unmounts or the URI changes.
 */
export function CodeEditor(props: CodeEditorProps): ReactElement {
  const { host, error: loadError } = useEditorHost();
  const container = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const applying = useRef(false);
  const [mounted, setMounted] = useState<editor.IStandaloneCodeEditor>();
  const [refusal, setRefusal] = useState<Refusal>();
  const slotAttempt = useSlotRetry(host?.models, refusal?.retry === true);

  useEffect(() => {
    const element = container.current;
    if (host === undefined || element === null) return;
    const { monaco, settings, models } = host;
    let lease: ReturnType<typeof models.acquire>;
    try {
      lease = models.acquire(props.uri, { text: latest.current.value, language: latest.current.language });
    } catch (error) {
      setRefusal(refusalOf(error));
      return;
    }
    setRefusal(undefined);
    const first = latest.current;
    const created = monaco.editor.create(element, {
      ...codeEditorOptions({ settings, purpose: first.purpose, readOnly: first.readOnly, wordWrap: first.wordWrap, fontFamily: monoFontOf(themeSnapshot().resolved.tokens) }),
      model: lease.model,
    } as editor.IStandaloneEditorConstructionOptions);
    let disposed = false;
    const listeners = [
      created.onDidChangeModelContent(() => {
        const { onChange } = latest.current;
        if (applying.current || onChange === undefined) return;
        // Monaco reports an edit from its own event, outside React's batching. The owner renders the text before the next key or a save
        // arrives: the effect below writes a `value` that differs from the model back into the model, and a save reads the text the owner
        // has rendered.
        flushSync(() => onChange(lease.model.getValue()));
      }),
    ];
    created.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => latest.current.onSave?.());
    const stopFont = subscribeTheme(() => created.updateOptions({ fontFamily: monoFontOf(themeSnapshot().resolved.tokens) }));
    const handle: CodeEditorHandle = {
      focus: () => void (!disposed && created.focus()),
      getValue: () => (disposed ? '' : lease.model.getValue()),
      revealLine: (line, where = 'centre') => void (!disposed && (where === 'top' ? created.revealLineNearTop(line) : created.revealLineInCenter(line))),
      selection: () => (disposed ? undefined : selectionOf(created.getSelection())),
      applyEdit: (edits) => {
        if (disposed || edits.length === 0) return;
        lease.model.pushEditOperations(
          [],
          edits.map((edit) => ({ range: { startLineNumber: edit.range.startLine, startColumn: edit.range.startColumn, endLineNumber: edit.range.endLine, endColumn: edit.range.endColumn }, text: edit.text })),
          () => null,
        );
      },
    };
    setMounted(created);
    latest.current.onReady?.(handle);
    return () => {
      disposed = true;
      stopFont();
      for (const listener of listeners) listener.dispose();
      created.dispose();
      lease.holder.release();
      setMounted(undefined);
    };
  }, [host, props.uri, slotAttempt]);

  useEffect(() => {
    if (mounted === undefined || host === undefined) return;
    mounted.updateOptions(codeEditorOptions({ settings: host.settings, purpose: props.purpose, readOnly: props.readOnly, wordWrap: props.wordWrap, fontFamily: monoFontOf(themeSnapshot().resolved.tokens) }) as editor.IEditorOptions);
  }, [mounted, host, props.purpose, props.readOnly, props.wordWrap]);

  useEffect(() => {
    const model = mounted?.getModel();
    if (host === undefined || model === null || model === undefined || model.getLanguageId() === props.language) return;
    host.monaco.editor.setModelLanguage(model, props.language);
  }, [mounted, host, props.language]);

  useEffect(() => {
    const model = mounted?.getModel();
    if (model === null || model === undefined || model.getValue() === props.value) return;
    applying.current = true;
    try {
      model.pushStackElement();
      model.pushEditOperations([], [{ range: model.getFullModelRange(), text: props.value }], () => null);
      model.pushStackElement();
    } finally {
      applying.current = false;
    }
  }, [mounted, props.value]);

  const decorations = props.decorations ?? NO_DECORATIONS;
  useEffect(() => {
    if (mounted === undefined) return;
    const collection = mounted.createDecorationsCollection(toModelDecorations(decorations) as editor.IModelDeltaDecoration[]);
    return () => collection.clear();
  }, [mounted, decorations]);

  const targets = useMemo<ZoneTargets | undefined>(() => (mounted === undefined ? undefined : { modified: mounted }), [mounted]);
  const message = loadError ?? refusal?.message;
  return (
    <>
      <div ref={container} className="agide-editor" data-testid="code-editor" />
      {message === undefined ? null : (
        <div role="alert" className="agide-editor-error">
          {message}
        </div>
      )}
      <ViewZoneHost zones={props.zones ?? NO_ZONES} targets={targets} />
    </>
  );
}
