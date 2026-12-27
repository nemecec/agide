import { isDeepStrictEqual } from 'node:util';
import type { LayoutDocument, LayoutIssue } from '../blocks/layout';
import type { BlockRegistry, BlocksEvent } from '../blocks/types';
import { writtenDiff, restoreWithheld, shownDiff, type LayoutLens } from './agentView';
import { describeDiff, diffLayouts, isEmptyDiff, type LayoutDiff } from './diff';
import { hashText, type LayoutFile, type LayoutFiles } from './LayoutFiles';
import type { ChangeSource, LayoutHistory } from './LayoutHistory';
import { applyPatch, type PatchOperation } from './jsonPatch';
import { migrateLayout } from './migrations';
import { validateLayoutDocument, type LayoutReport } from './validate';

export const DEFAULT_LAYOUT_ID = 'session';

export type LayoutErrorCode = 'not_found' | 'stale_revision' | 'invalid' | 'read_only' | 'undo_unavailable';

export class LayoutError extends Error {
  constructor(
    readonly code: LayoutErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'LayoutError';
  }
}

export type LayoutInput = { readonly document: unknown } | { readonly patch: readonly PatchOperation[] };

export interface LastChange {
  readonly revision: number;
  readonly source: ChangeSource;
  readonly summary: readonly string[];
  readonly at: number;
}

export interface LayoutView {
  readonly layoutId: string;
  readonly layout: LayoutDocument;
  readonly revision: number;
  /** `preset` until the profile holds a file for the layout. */
  readonly origin: 'preset' | 'file';
  readonly readOnly: boolean;
  /** Problems of the file on disk that the app did not load. The running layout is the last valid one. */
  readonly fileIssues: readonly LayoutIssue[];
  readonly lastChange?: LastChange;
}

export interface ApplyResult {
  readonly layoutId: string;
  readonly changed: boolean;
  readonly revision: number;
  readonly previousRevision: number;
  readonly diff: LayoutDiff;
  readonly summary: readonly string[];
  readonly warnings: readonly LayoutIssue[];
  /** Arguments of `layout_undo` that restore the previous revision. */
  readonly undo: { readonly layoutId: string; readonly toRevision: number };
}

interface State {
  doc: LayoutDocument;
  origin: 'preset' | 'file';
  readOnly: boolean;
  fileIssues: LayoutIssue[];
  /** The content of the file that the app last read or wrote. */
  fileHash?: string;
  migratedFrom?: number;
  lastChange?: LastChange;
}

export interface LayoutManagerOptions {
  readonly files: LayoutFiles;
  readonly presets: readonly LayoutDocument[];
  readonly registry: BlockRegistry;
  readonly history: LayoutHistory;
  readonly emit: (event: BlocksEvent) => void;
  readonly clock?: () => number;
}

const issue = (path: string, message: string): LayoutIssue => ({ path, message });

const seenDiff = (diff: LayoutDiff, before: LayoutDocument, after: LayoutDocument, lens: LayoutLens | undefined): LayoutDiff =>
  lens === undefined ? diff : shownDiff(diff, lens(before), lens(after));

/**
 * Layouts of one profile: shipped presets, files in the profile, the revision history and the window's layout.
 * The file is the source of truth. An invalid file never replaces the running layout and is never rewritten: while
 * it is invalid, changes stay in memory and the next valid file replaces them.
 */
export class LayoutManager {
  private readonly states = new Map<string, State>();
  private active = DEFAULT_LAYOUT_ID;
  private readonly clock: () => number;

  constructor(private readonly options: LayoutManagerOptions) {
    this.clock = options.clock ?? Date.now;
  }

  start(): void {
    this.active = this.options.files.readWindowLayout() ?? DEFAULT_LAYOUT_ID;
    if (!this.knows(this.active)) this.active = DEFAULT_LAYOUT_ID;
    this.state(this.active);
    this.options.files.watch((id) => this.reloadFromDisk(id));
  }

  stop(): void {
    this.options.files.close();
  }

  activeId(): string {
    return this.active;
  }

  list(): { id: string; title: string; active: boolean; origin: 'preset' | 'file' }[] {
    const presetIds = this.options.presets.map((p) => p.id);
    const profileIds = this.options.files.ids().filter((id) => !presetIds.includes(id)).sort();
    return [...presetIds, ...profileIds].flatMap((id) => {
      const state = this.stateOrUndefined(id);
      return state ? [{ id, title: state.doc.title, active: id === this.active, origin: state.origin }] : [];
    });
  }

  get(layoutId: string = this.active): LayoutView {
    const state = this.stateOrUndefined(layoutId);
    if (!state) throw this.notFound(layoutId);
    return {
      layoutId,
      layout: structuredClone(state.doc),
      revision: state.doc.revision,
      origin: state.origin,
      readOnly: state.readOnly,
      fileIssues: state.fileIssues,
      ...(state.lastChange ? { lastChange: state.lastChange } : {}),
    };
  }

  switchTo(layoutId: string): LayoutView {
    if (!this.stateOrUndefined(layoutId)) throw this.notFound(layoutId);
    if (layoutId !== this.active) {
      this.options.files.writeWindowLayout(layoutId);
      this.active = layoutId;
      this.options.emit({ type: 'layout.applied', layoutId, revision: this.get(layoutId).revision });
    }
    return this.get(layoutId);
  }

  /** Validates a full document or a patch against the layout without applying it. `lens` is what the caller sees of a layout: its change is read against that, and the diff shows no more. */
  validate(layoutId: string, input: LayoutInput, lens?: LayoutLens): { report: LayoutReport; diff?: LayoutDiff; summary?: string[] } {
    const state = this.stateOrUndefined(layoutId);
    if (!state) throw this.notFound(layoutId);
    const candidate = this.candidate(layoutId, state, input, lens);
    if (!candidate.ok) return { report: { ok: false, errors: candidate.issues, warnings: [], placeholders: [] } };
    const report = validateLayoutDocument(candidate.value, this.options.registry);
    if (!report.layout) return { report };
    const diff = seenDiff(candidate.written ? writtenDiff(diffLayouts(state.doc, report.layout), lens!(state.doc), candidate.written) : diffLayouts(state.doc, report.layout), state.doc, report.layout, lens);
    return { report, diff, summary: describeDiff(diff) };
  }

  apply(layoutId: string, expectedRevision: number, input: LayoutInput, source: ChangeSource = 'ui', lens?: LayoutLens): ApplyResult {
    const state = this.stateOrUndefined(layoutId);
    if (!state) throw this.notFound(layoutId);
    if (state.readOnly) {
      throw new LayoutError('read_only', `layout ${layoutId} was written by a newer version of the app and is open read only`);
    }
    if (expectedRevision !== state.doc.revision) throw this.stale(layoutId, state, expectedRevision);
    const candidate = this.candidate(layoutId, state, input, lens);
    if (!candidate.ok) throw this.invalid(candidate.issues);
    const report = validateLayoutDocument(candidate.value, this.options.registry);
    if (!report.layout) throw this.invalid(report.errors);
    return this.commit(layoutId, state, report.layout, source, report.warnings, lens, candidate.written);
  }

  /** Applies an earlier revision as a new one, so an undo can itself be undone. Default: the newest readable revision before the current one. */
  undo(layoutId: string, toRevision?: number, lens?: LayoutLens): ApplyResult {
    const state = this.stateOrUndefined(layoutId);
    if (!state) throw this.notFound(layoutId);
    const target = toRevision ?? this.revisionBefore(layoutId, state);
    this.ensureBase(layoutId, state);
    const entry = this.options.history.get(layoutId, target);
    if (!entry) {
      const known = this.options.history.list(layoutId).filter((entry) => this.options.history.get(layoutId, entry.revision) !== undefined).map((e) => e.revision);
      throw new LayoutError('undo_unavailable', `no revision ${target} of layout ${layoutId} in the history; available: ${known.join(', ') || 'none'}`);
    }
    if (state.readOnly) throw new LayoutError('read_only', `layout ${layoutId} is open read only`);
    return this.commit(layoutId, state, entry.document, 'undo', [], lens);
  }

  /** The document `undo` would apply, or `undefined` when the history lacks the revision. */
  undoTarget(layoutId: string, toRevision?: number): LayoutDocument | undefined {
    const state = this.stateOrUndefined(layoutId);
    if (!state) throw this.notFound(layoutId);
    return this.options.history.get(layoutId, toRevision ?? this.revisionBefore(layoutId, state))?.document;
  }

  /** The revision an undo without a number goes to. A file can raise the revision by more than one, so the number before the current one may never have existed. */
  private revisionBefore(layoutId: string, state: State): number {
    const { revision } = state.doc;
    return this.options.history.list(layoutId).find((entry) => entry.revision < revision && this.options.history.get(layoutId, entry.revision) !== undefined)?.revision ?? revision - 1;
  }

  /** Takes over the file of a layout when its content is not the one that the app last read or wrote. */
  reloadFromDisk(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    const file = this.options.files.read(id);
    if (file === undefined) {
      const preset = this.options.presets.find((p) => p.id === id);
      if (preset && (state.origin === 'file' || state.fileIssues.length > 0)) {
        state.readOnly = false;
        delete state.fileHash;
        this.ensureBase(id, state);
        this.adopt(id, state, { ...preset, revision: state.doc.revision + 1 }, 'preset', 'preset');
      }
      return;
    }
    if (file.hash === state.fileHash) return;
    state.fileHash = file.hash;
    const loaded = this.parseFile(file);
    if (loaded.kind !== 'newer') state.readOnly = false;
    if (loaded.kind === 'invalid') {
      state.fileIssues = loaded.issues;
      this.options.emit({ type: 'layout.applied', layoutId: id, revision: state.doc.revision });
      return;
    }
    if (loaded.kind === 'newer') {
      state.fileIssues = [issue('/schemaVersion', `the file has schemaVersion ${loaded.schemaVersion}; this build reads up to 1. The running layout stays`)];
      this.options.emit({ type: 'layout.applied', layoutId: id, revision: state.doc.revision });
      return;
    }
    const revision = Math.max(state.doc.revision + 1, loaded.layout.revision);
    this.ensureBase(id, state);
    if (loaded.migratedFrom !== undefined) state.migratedFrom = loaded.migratedFrom;
    this.adopt(id, state, { ...loaded.layout, id, revision }, 'file', 'file');
  }

  private commit(layoutId: string, state: State, next: LayoutDocument, source: ChangeSource, warnings: readonly LayoutIssue[], lens?: LayoutLens, written?: unknown): ApplyResult {
    const previous = state.doc;
    const document: LayoutDocument = { ...next, id: layoutId, revision: previous.revision + 1 };
    const base = diffLayouts(previous, document);
    const applied = lens && written ? writtenDiff(base, lens(previous), written) : base;
    const diff = seenDiff(applied, previous, document, lens);
    const undo = { layoutId, toRevision: previous.revision };
    if (isEmptyDiff(applied)) {
      return { layoutId, changed: false, revision: previous.revision, previousRevision: previous.revision, diff, summary: ['no change'], warnings, undo };
    }
    // The file can hold an edit of the user that the watcher has not reported yet.
    this.reloadFromDisk(layoutId);
    if (state.doc !== previous) throw this.stale(layoutId, state, previous.revision);
    this.ensureBase(layoutId, state);
    const change = describeDiff(applied);
    const summary = describeDiff(diff);
    if (state.fileIssues.length > 0) {
      const held = [...warnings, issue('/file', 'the file on disk is invalid and was not rewritten; the change lives in memory until the file is valid again')];
      this.adopt(layoutId, state, document, source, state.origin, change, state.fileIssues);
      return { layoutId, changed: true, revision: document.revision, previousRevision: previous.revision, diff, summary, warnings: held, undo };
    }
    if (state.migratedFrom !== undefined) {
      this.options.files.keepOriginal(layoutId, state.migratedFrom);
      delete state.migratedFrom;
    }
    const fileHash = this.options.files.write(layoutId, document, state.fileHash);
    // An editor saved the file since the look above: the next round takes that edit over first.
    if (fileHash === undefined) return this.commit(layoutId, state, next, source, warnings, lens, written);
    state.fileHash = fileHash;
    this.adopt(layoutId, state, document, source, 'file', change);
    return { layoutId, changed: true, revision: document.revision, previousRevision: previous.revision, diff, summary, warnings, undo };
  }

  private adopt(
    layoutId: string,
    state: State,
    document: LayoutDocument,
    source: ChangeSource,
    origin: 'preset' | 'file',
    summary?: readonly string[],
    fileIssues: LayoutIssue[] = [],
  ): void {
    const before = state.doc;
    state.doc = document;
    state.origin = origin;
    state.fileIssues = fileIssues;
    state.lastChange = {
      revision: document.revision,
      source,
      summary: summary ?? describeDiff(diffLayouts(before, document)),
      at: this.clock(),
    };
    this.record(layoutId, document, source);
    this.options.emit({ type: 'layout.applied', layoutId, revision: document.revision });
  }

  private ensureBase(layoutId: string, state: State): void {
    if (!this.options.history.get(layoutId, state.doc.revision)) this.record(layoutId, state.doc, state.origin === 'file' ? 'file' : 'preset');
  }

  /** A history that takes no rows stops no change: the window and the file get it, and only an undo misses the revision. */
  private record(layoutId: string, document: LayoutDocument, source: ChangeSource): void {
    try {
      this.options.history.record({ layoutId, revision: document.revision, document, source, at: this.clock() });
    } catch (error) {
      console.warn(`layout ${layoutId}: revision ${document.revision} is not in the history:`, error);
    }
  }

  private candidate(
    layoutId: string,
    state: State,
    input: LayoutInput,
    lens?: LayoutLens,
  ): { ok: true; value: unknown; written?: unknown } | { ok: false; issues: LayoutIssue[] } {
    const seen = lens?.(state.doc) ?? state.doc;
    let value: unknown;
    if ('patch' in input) {
      const patched = applyPatch(seen, input.patch);
      if (!patched.ok) return { ok: false, issues: [...patched.issues] };
      value = patched.value;
    } else {
      value = input.document;
      if (typeof value === 'object' && value !== null && (value as { id?: unknown }).id !== layoutId) {
        return { ok: false, issues: [issue('/id', `the document id must be ${layoutId}, the layout you apply it to`)] };
      }
    }
    if (lens === undefined) return { ok: true, value };
    const restored = restoreWithheld(value, state.doc, seen);
    return restored.issues.length === 0 ? { ok: true, value: restored.value, written: value } : { ok: false, issues: [...restored.issues] };
  }

  private invalid(issues: readonly LayoutIssue[]): LayoutError {
    return new LayoutError('invalid', `the layout is invalid: ${issues.map((i) => `${i.path || '/'} ${i.message}`).join('; ')}`, { issues });
  }

  private stale(layoutId: string, state: State, expected: number): LayoutError {
    return new LayoutError(
      'stale_revision',
      `layout ${layoutId} is at revision ${state.doc.revision}, not ${expected}; call layout_get and apply your change to the current revision`,
      { currentRevision: state.doc.revision },
    );
  }

  private notFound(layoutId: string): LayoutError {
    const ids = this.list().map((l) => l.id);
    return new LayoutError('not_found', `no layout ${layoutId}; layouts: ${ids.join(', ')}`);
  }

  private knows(id: string): boolean {
    return this.options.presets.some((p) => p.id === id) || this.options.files.ids().includes(id);
  }

  private stateOrUndefined(id: string): State | undefined {
    return this.knows(id) ? this.state(id) : undefined;
  }

  private state(id: string): State {
    const existing = this.states.get(id);
    if (existing) return existing;
    const preset = this.options.presets.find((p) => p.id === id);
    const fallback = preset ?? this.options.presets.find((p) => p.id === DEFAULT_LAYOUT_ID);
    if (!fallback) throw new LayoutError('not_found', `no layout ${id}`);
    const state: State = { doc: { ...structuredClone(fallback), id }, origin: 'preset', readOnly: false, fileIssues: [] };
    const file = this.options.files.read(id);
    if (file) {
      state.fileHash = file.hash;
      const loaded = this.parseFile(file);
      if (loaded.kind === 'ok') {
        state.doc = { ...loaded.layout, id };
        state.origin = 'file';
        if (loaded.migratedFrom !== undefined) state.migratedFrom = loaded.migratedFrom;
      } else if (loaded.kind === 'newer') {
        state.fileIssues = [issue('/schemaVersion', `the file has schemaVersion ${loaded.schemaVersion}; this build reads up to 1. It opens read only`)];
        state.readOnly = true;
      } else {
        state.fileIssues = loaded.issues;
      }
    }
    this.continueHistory(id, state);
    this.states.set(id, state);
    return state;
  }

  /**
   * Numbers a layout after its recorded revisions, unless it is the newest of them: the history keeps the highest revisions,
   * so a change with a lower one would drop out of it at once and could not be undone.
   */
  private continueHistory(id: string, state: State): void {
    const newest = this.options.history.list(id)[0]?.revision;
    if (newest === undefined || newest < state.doc.revision) return;
    const renumbered = { ...state.doc, revision: newest };
    const recorded = isDeepStrictEqual(this.options.history.get(id, newest)?.document, renumbered);
    state.doc = recorded ? renumbered : { ...renumbered, revision: newest + 1 };
  }

  private parseFile(
    file: LayoutFile,
  ):
    | { kind: 'ok'; layout: LayoutDocument; migratedFrom?: number }
    | { kind: 'newer'; schemaVersion: number }
    | { kind: 'invalid'; issues: LayoutIssue[] } {
    if ('unreadable' in file) return { kind: 'invalid', issues: [issue('', `the file cannot be read: ${file.unreadable}`)] };
    let raw: unknown;
    try {
      raw = JSON.parse(file.text);
    } catch (error) {
      return { kind: 'invalid', issues: [issue('', `the file is not valid JSON: ${(error as Error).message}`)] };
    }
    const migrated = migrateLayout(raw);
    if (migrated.status === 'newer') return { kind: 'newer', schemaVersion: migrated.schemaVersion };
    if (migrated.status === 'invalid') return { kind: 'invalid', issues: [issue('', migrated.message)] };
    const report = validateLayoutDocument(migrated.document, this.options.registry);
    if (!report.layout) return { kind: 'invalid', issues: [...report.errors] };
    return { kind: 'ok', layout: report.layout, ...(migrated.migratedFrom === undefined ? {} : { migratedFrom: migrated.migratedFrom }) };
  }
}

export { hashText };
