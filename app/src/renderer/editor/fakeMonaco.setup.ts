import { DEFAULT_EDITOR_SETTINGS, type EditorSettings } from '../../core/editor/settings';
import type { EditorHost } from './editorHost';
import { lineEndingOf, withLineEnding, type LineEnding } from '../../core/editor/lineEndings';
import { createModelRegistry } from './models';
import { createTextModel } from './modelText';

/**
 * A stand-in for the parts of Monaco that `CodeEditor` and `DiffView` use, so their wiring is tested without a browser; what
 * real Monaco does is checked by the probe of `docs/measurements/w-monaco.md`. Test support only: no component imports it.
 */
export class FakeModel {
  disposed = false;
  language: string;
  readonly edits: unknown[] = [];
  private listeners: (() => void)[] = [];
  private text = '';
  private eol: LineEnding = '\n';
  constructor(
    readonly uri: string,
    text: string,
    language: string,
  ) {
    this.language = language;
    this.take(text);
  }
  /** Monaco leaves a byte order mark out of the text and gives all lines one line ending. */
  private take(text: string): void {
    this.eol = lineEndingOf(text) === '\r\n' ? '\r\n' : '\n';
    this.text = withLineEnding(text.replace(/^\uFEFF/u, ''), this.eol);
  }
  getValue = (): string => this.text;
  getLanguageId = (): string => this.language;
  getEOL = (): string => this.eol;
  pushEOL = (sequence: number): void => {
    this.eol = sequence === 1 ? '\r\n' : '\n';
    this.text = withLineEnding(this.text, this.eol);
    this.emit();
  };
  getFullModelRange = () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 9, endColumn: 9 });
  pushStackElement = (): void => undefined;
  pushEditOperations = (_before: unknown, operations: { text: string }[]): null => {
    this.edits.push(...operations);
    this.text = withLineEnding(operations[0]?.text ?? this.text, this.eol);
    this.emit();
    return null;
  };
  setValue = (text: string): void => {
    this.take(text);
    this.emit();
  };
  dispose = (): void => void (this.disposed = true);
  onChange = (listener: () => void): { dispose(): void } => {
    this.listeners.push(listener);
    return { dispose: () => void (this.listeners = this.listeners.filter((entry) => entry !== listener)) };
  };
  emit = (): void => this.listeners.forEach((listener) => listener());
  /** A change that comes from the user typing. */
  type = (text: string): void => {
    this.text = text;
    this.emit();
  };
}

type Selection = { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };

export class FakeEditor {
  disposed = false;
  focused = 0;
  options: Record<string, unknown>;
  model: FakeModel | null;
  selection: Selection | null = null;
  readonly commands: { keybinding: number; handler: () => void }[] = [];
  readonly collections: { specs: unknown[]; cleared: boolean; dropped: boolean }[] = [];
  readonly revealed: string[] = [];
  readonly zoneCalls: string[] = [];
  readonly zones = new Map<string, unknown>();
  private zoneSequence = 0;
  visible = [{ startLineNumber: 1, endLineNumber: 20 }];
  private handlers = new Map<string, (() => void)[]>();
  constructor(options: Record<string, unknown>) {
    this.options = { ...options };
    this.model = (options['model'] as FakeModel | undefined) ?? null;
  }
  private subscribe(name: string, listener: () => void): { dispose(): void } {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), listener]);
    return { dispose: () => void this.handlers.set(name, (this.handlers.get(name) ?? []).filter((entry) => entry !== listener)) };
  }
  fire = (name: string): void => (this.handlers.get(name) ?? []).forEach((listener) => listener());
  listenerCount = (name: string): number => this.handlers.get(name)?.length ?? 0;
  onDidChangeModelContent = (listener: () => void) => {
    const own = this.model?.onChange(listener);
    return { dispose: () => own?.dispose() };
  };
  onDidScrollChange = (listener: () => void) => this.subscribe('scroll', listener);
  onDidLayoutChange = (listener: () => void) => this.subscribe('layout', listener);
  onDidChangeHiddenAreas = (listener: () => void) => this.subscribe('hidden', listener);
  addCommand = (keybinding: number, handler: () => void): string => {
    this.commands.push({ keybinding, handler });
    return 'command';
  };
  updateOptions = (options: Record<string, unknown>): void => void Object.assign(this.options, options);
  getModel = (): FakeModel | null => this.model;
  createDecorationsCollection = (specs: unknown[]) => {
    // Monaco keeps no decorations for an editor without a model.
    const collection = { specs, cleared: false, dropped: this.model === null };
    this.collections.push(collection);
    return { clear: () => void (collection.cleared = true) };
  };
  /** Monaco drops the decorations of an editor whose model changes. */
  dropDecorations = (): void => this.collections.forEach((collection) => void (collection.dropped = true));
  /** The decorations that Monaco would still draw. */
  liveDecorations = (): unknown[][] => this.collections.filter((collection) => !collection.cleared && !collection.dropped).map((collection) => collection.specs);
  focus = (): void => void (this.focused += 1);
  revealLineNearTop = (line: number): void => void this.revealed.push(`top:${String(line)}`);
  revealLineInCenter = (line: number): void => void this.revealed.push(`centre:${String(line)}`);
  getSelection = (): Selection | null => this.selection;
  getVisibleRanges = () => this.visible;
  changeViewZones = (callback: (accessor: { addZone(zone: unknown): string; removeZone(id: string): void; layoutZone(id: string): void }) => void): void => {
    // Monaco ignores a change of zones on an editor that is gone or has no model.
    if (this.disposed || this.model === null) return;
    callback({
      addZone: (zone) => {
        const id = `zone${String((this.zoneSequence += 1))}`;
        this.zones.set(id, zone);
        this.zoneCalls.push(`add:${id}`);
        return id;
      },
      removeZone: (id) => {
        this.zones.delete(id);
        this.zoneCalls.push(`remove:${id}`);
      },
      layoutZone: (id) => void this.zoneCalls.push(`layout:${id}`),
    });
  };
  dispose = (): void => void (this.disposed = true);
}

export class FakeDiffEditor {
  disposed = false;
  options: Record<string, unknown>;
  models: { original: FakeModel; modified: FakeModel } | null = null;
  accessibleViewerOpened = 0;
  readonly original: FakeEditor;
  readonly modified: FakeEditor;
  private updateListeners: (() => void)[] = [];
  constructor(options: Record<string, unknown>) {
    this.options = { ...options };
    this.original = new FakeEditor({});
    this.modified = new FakeEditor({});
  }
  readonly modelSets: ({ original: FakeModel; modified: FakeModel } | null)[] = [];
  setModel = (models: { original: FakeModel; modified: FakeModel } | null): void => {
    this.modelSets.push(models);
    this.models = models;
    this.original.model = models?.original ?? null;
    this.modified.model = models?.modified ?? null;
    // Monaco drops the view zones and the decorations of an editor whose model changes.
    this.original.zones.clear();
    this.modified.zones.clear();
    this.original.dropDecorations();
    this.modified.dropDecorations();
  };
  getModel = () => this.models;
  getOriginalEditor = (): FakeEditor => this.original;
  getModifiedEditor = (): FakeEditor => this.modified;
  updateOptions = (options: Record<string, unknown>): void => void Object.assign(this.options, options);
  onDidUpdateDiff = (listener: () => void) => {
    this.updateListeners.push(listener);
    return { dispose: () => void (this.updateListeners = this.updateListeners.filter((entry) => entry !== listener)) };
  };
  fireUpdate = (): void => this.updateListeners.forEach((listener) => listener());
  accessibleDiffViewerNext = (): void => void (this.accessibleViewerOpened += 1);
  dispose = (): void => void (this.disposed = true);
}

export interface FakeMonacoRig {
  readonly host: EditorHost;
  readonly editors: FakeEditor[];
  readonly diffs: FakeDiffEditor[];
  readonly models: FakeModel[];
  readonly languageChanges: { model: FakeModel; language: string }[];
}

/** An `EditorHost` over the fakes, with the real model registry. */
export function fakeMonacoRig(
  settings: EditorSettings = DEFAULT_EDITOR_SETTINGS,
  modelOf: (text: string, language: string, uri: string) => FakeModel = (text, language, uri) => new FakeModel(uri, text, language),
): FakeMonacoRig {
  const editors: FakeEditor[] = [];
  const diffs: FakeDiffEditor[] = [];
  const models: FakeModel[] = [];
  const languageChanges: { model: FakeModel; language: string }[] = [];
  const monaco = {
    KeyMod: { CtrlCmd: 2048 },
    KeyCode: { KeyS: 49 },
    Uri: { parse: (value: string) => value },
    editor: {
      createModel: (text: string, language: string, uri: string) => {
        const model = modelOf(text, language, uri);
        models.push(model);
        return model;
      },
      create: (_element: HTMLElement, options: Record<string, unknown>) => {
        const created = new FakeEditor(options);
        editors.push(created);
        return created;
      },
      createDiffEditor: (_element: HTMLElement, options: Record<string, unknown>) => {
        const created = new FakeDiffEditor(options);
        diffs.push(created);
        return created;
      },
      setModelLanguage: (model: FakeModel, language: string) => {
        model.language = language;
        languageChanges.push({ model, language });
      },
    },
  };
  const registry = createModelRegistry<FakeModel>(
    {
      create: (uri, text, language) => createTextModel(text, (body) => monaco.editor.createModel(body, language, uri)),
      dispose: (model) => model.dispose(),
    },
    () => settings.maxModels,
  );
  return { host: { monaco: monaco as never, settings, models: registry as never }, editors, diffs, models, languageChanges };
}
