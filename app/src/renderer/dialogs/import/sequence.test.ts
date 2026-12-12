// @vitest-environment jsdom
import { act, createElement, Fragment, isValidElement, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImportDialog } from './ImportDialog';
import { render, renderHook } from '../../testing/render';
import { retainJobs } from './trackedJobs';
import { closeDialog } from '../dialogStore';
import { IMPORT_BATCH_MAX, PAGE, type ImportCandidate } from '../../../core/import/types';
import { installFakeApi } from '../../testing/fakeApi';
import { useImport } from './useImport';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Field, TextField } from '../../ui/Field';
import { Candidates } from './Candidates';
import { TargetSelect } from './TargetSelect';
import { PageOf } from './PageOf';
import { Places } from './Places';
import { History } from './History';
import { Warnings } from './Warnings';

type Props = Record<string, any>;
type Control = {
  type: ReturnType<typeof createElement>['type'];
  props: Props;
};
interface Action { kind: string; n: number }
type Request = {
  name: string;
  args: Props;
  epoch: number;
  rid: string | undefined;
  cancelled: boolean;
  superseded: boolean;
  finish: (fail: boolean) => void;
};
const state = vi.hoisted((): { rig?: Rig; work?: Promise<void>; signal?: AbortSignal } => ({}));
// Observe calls to setters from a retired dialog. Preserve the identity of each setter.
vi.mock('react', async original => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useState(initial: unknown) {
      const [value, set] = react.useState(initial);
      const rig = state.rig;
      if (!rig) return [value, set];
      let setter = rig.setters.get(set);
      if (!setter) {
        const epoch = rig.epoch;
        setter = next => {
          if (!rig.open || epoch !== rig.epoch) rig.hit('A closed dialog must ignore state updates');
          set(next);
        };
        rig.setters.set(set, setter);
      }
      return [value, setter];
    },
  };
});

// Keep the dialog, effects and callbacks. Capture the view before rendering its visual controls.
vi.mock('../../ui/Dialog', () => ({
  DialogContent: (props: Props) => {
    const rig = state.rig!;
    rig.controls = flatten([props.children, props.footer]);
    const parts = rig.controls.filter((c: Control) => c.type === Places || c.type === History);
    return createElement(Fragment, {}, ...parts.map((p: Control) => createElement(p.type, {
      ...p.props,
      key: p.type === Places ? 'places' : 'history'
    })));
  }
}));
vi.mock('./Places', async original => {
  const mod = await original<typeof import('./Places')>();
  return {
    Places: function PlaceProbe(props: any) {
      state.rig!.placeControls = flatten(mod.Places(props));
      return null;
    }
  };
});
vi.mock('./History', async original => {
  const mod = await original<typeof import('./History')>();
  return {
    History: function HistoryProbe(props: any) {
      state.rig!.historyControls = flatten(mod.History(props));
      return null;
    }
  };
});
function flatten(node: any, out: Control[] = []): Control[] {
  if (Array.isArray(node)) {
    for (const n of node) flatten(n, out);
    return out;
  }
  if (!isValidElement<Props>(node)) return out;
  const { type, props } = node;
  out.push({ type, props });
  if (type === PageOf) props.items.slice(0, PAGE).forEach((item: any, i: number) => flatten(props.children(item, i), out));
  else if (type === Field) flatten(props.children({}), out);
  else flatten(props.children, out);
  return out;
}
const sourceNames = ['cli', 'desktop', 'other'];
const rowId = (i: number) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const initialTime = Date.UTC(2025, 0, 1);
const time = (n: number) => new Date(initialTime + n * 1000).toISOString();
const countStates = new Set(['imported', 'running', 'pending']);
const inputName = (id: string, args: Props) => id === 'import_log' && args.importIds ? 'status' : id;
function random(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = Math.imul(x, 1664525) + 1013904223 >>> 0;
    return x / 4294967296;
  };
}
class Rig {
  readonly setters = new WeakMap<Function, (next: unknown) => void>();
  epoch = 0;
  open = false;
  view?: Awaited<ReturnType<typeof render>>;
  controls: Control[] = [];
  placeControls: Control[] = [];
  historyControls: Control[] = [];
  listeners = new Set<(e: Props) => void>();
  pending: Request[] = [];
  deliveries = 0;
  hold = new Set<string>();
  stale = false;
  revision = 0;
  jobs: Props[] = [];
  jobIds = new Set<string>();
  places = new Set(sourceNames);
  facts: Props[];
  seen = new Map<string, Props>();
  seenAt = new Map<string, number>();
  seenHistory = new Map<string, string>();
  heldHistory = new Map<string, string>();
  violations = new Map<string, string>();
  lastScanFailed = false;
  eventGeneration = 0;
  checkedGeneration = 0;
  observedConfirmation: Map<string, string> | undefined;
  pressCount = 0;
  doubleFollowup = false;
  lastResult = '';
  pick = 'ok';
  snap = 0;
  sourceGeneration = 0;
  cursorScope = new Map<string, string>();
  lastQueryScope = '';
  askedScope: string | undefined;
  chosenFolder = '';
  folders = ['folder', 'archive'];
  treeFailed = false;
  refuseNextRun = false;
  runRefused = false;
  acceptedRetry = false;
  disabledPlaces = new Set<string>();
  calls: { name: string; args: Props }[] = [];
  confirmationScope() {
    const ids = this.items().selected.map((r: Props) =>
      [r.sessionId, r.sourceId, JSON.stringify(r.imports)]).sort();
    return JSON.stringify([this.controls.find(c => c.type === TargetSelect)?.props.value,
      this.controls.find(c => c.props.label === 'Continue the same session')?.props.checked, ids]);
  }
  constructor(seed: number, readonly signal: AbortSignal) {
    // Large pages include metadata-only sessions, so Select shown stays inexpensive.
    const large = seed % 12 === 0;
    this.facts = Array.from({
      length: large ? 207 : 9
    }, (_, i) => ({
      sessionId: rowId(i),
      sourceId: i % 3 === 2 ? 'other' : i > 8 && i <= 201 ? 'desktop' : 'cli',
      title: (i % 2 ? 'Blue ' : 'Green ') + i,
      titleFrom: 'custom',
      cwd: '/work/' + i,
      cwdExists: i < 9 || i > 201,
      sizeBytes: i < 9 || i > 201 ? 10 : 0,
      entrypoint: i % 3 === 0 || i > 8 && i <= 201 ? 'desktop' : 'cli',
      accountFrom: 'folder',
      lastActiveAt: time(500 - i),
      maybeRunning: false,
      archived: i === 8,
      imports: []
    }));
    this.jobs.push(this.job('seed-finished', this.facts[3]!, 'imported'), this.job('seed-pending', this.facts[4]!, 'pending'));
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        invoke: (id: string, args: Props, rid?: string) => this.invoke(id, args, rid),
        cancel: async (rid: string) => {
          const p = this.pending.find(p => p.rid === rid);
          if (p) p.cancelled = true;
        },
        subscribe: (f: (e: Props) => void) => {
          this.listeners.add(f);
          return () => this.listeners.delete(f);
        }
      }
    });
  }
  job(importId: string, row: Props, jobState: string, targetProfile = 'own'): Props {
    return {
      importId,
      sourceSessionId: row.sessionId,
      sourceFolder: '/' + row.sourceId,
      sourceCwd: row.cwd,
      sourceTitle: row.title,
      targetProfile,
      mode: 'fork',
      requestedAt: time(++this.revision),
      state: jobState,
      newSessionId: rowId(1000 + this.revision)
    };
  }
  hit(key: string, detail = '') {
    if (!this.violations.has(key)) this.violations.set(key, detail || this.lastResult);
  }
  items(): Props {
    return this.controls.find(c => c.type === Candidates)?.props ?? {
      rows: [],
      selected: []
    };
  }
  button(): Props {
    return this.controls.find(c => c.type === Button && c.props.variant === 'primary')!.props;
  }
  warning(): Props {
    return this.controls.find(c => c.type === Warnings)!.props;
  }
  checked() {
    return new Set(this.controls.filter(c => c.type === Checkbox && sourceNames.includes(c.props.label) && c.props.checked).map(c => c.props.label));
  }
  fire(ids = ['external']) {
    this.eventGeneration++;
    this.pending.filter(p => p.name === 'status' || p.name === 'import_log').forEach(p => {
      p.superseded = true;
    });
    this.listeners.forEach(f => f({
      type: 'import.jobs_changed',
      importIds: ids
    }));
  }
  async mount() {
    this.signal.throwIfAborted();
    if (this.open) return;
    this.epoch++;
    this.open = true;
    this.chosenFolder = '';
    this.askedScope = undefined;
    this.runRefused = false;
    this.acceptedRetry = false;
    this.seenAt.clear();
    this.seen.clear();
    this.seenHistory.clear();
    this.heldHistory.clear();
    this.lastScanFailed = false;
    this.view = await render(createElement(ImportDialog, {
      onClose: () => {}
    }));
  }
  async close() {
    if (!this.open) return;
    this.open = false;
    await this.view!.unmount();
    this.controls = [];
    this.placeControls = [];
    this.historyControls = [];
  }
  async cleanup() {
    await this.close();
    if (this.jobIds.size) retainJobs([], this.jobIds);
    vi.clearAllTimers();
    delete state.rig;
  }
  history(id: string) {
    return this.jobs.filter(j => j.sourceSessionId === id && countStates.has(j.state)).map(j => ({
      at: j.requestedAt,
      state: j.state,
      targetProfileId: j.targetProfile
    }));
  }
  rows(a: Props) {
    const available = this.facts.filter(r => this.places.has(r.sourceId) && !this.disabledPlaces.has(r.sourceId)
      && (a.sourceIds.includes(r.sourceId) || r.entrypoint === 'desktop' && a.sourceIds.includes('desktop'))
      && !(a.hideArchived && r.archived) && r.title.toLowerCase().includes((a.query ?? '').trim().toLowerCase()));
    const rows = available.map<Props>(r => ({
      ...r,
      imports: this.history(r.sessionId)
    })).filter(r => !(a.hideImported && r.imports.length));
    const prefix = a.cursor ? a.cursor.split('~')[0] : rowId(++this.snap);
    const scope = JSON.stringify([this.epoch, this.sourceGeneration, [...a.sourceIds].sort(), a.query, a.hideImported, a.hideArchived]);
    if (scope !== this.lastQueryScope) this.cursorScope.clear();
    this.lastQueryScope = scope;
    if (a.cursor && this.cursorScope.get(prefix) !== scope) this.hit('A retained cursor belongs to the current source, places and query', a.cursor);
    this.cursorScope.set(prefix, scope);
    const startId = a.cursor?.split('|')[1];
    const start = startId ? Number(startId.slice(-12)) + 1 : 0;
    const rest = rows.filter(r => Number(r.sessionId.slice(-12)) >= start);
    const items = rest.slice(0, PAGE);
    const firstCursor = prefix + '~';
    return {
      items,
      cursor: a.cursor ?? firstCursor,
      firstCursor,
      ...(rest.length > PAGE && {
        next: firstCursor + items.at(-1)!.lastActiveAt + '|' + items.at(-1)!.sessionId
      })
    };
  }
  checkRun(a: Props) {
    const checked = this.checked();
    const warnings = this.warning().warnings;
    this.lastResult = 'checked=' + [...checked].join(',') + ' submitted=' + a.items.map((i: Props) => i.sourceId + '/' + Number(i.sessionId.slice(-12))).join(',');
    if (this.observedConfirmation && this.confirmationScope() !== this.askedScope) this.hit('Confirmation applies only to the selection, mode, target and history originally shown');
    if ((a.folderId ?? '') !== this.chosenFolder || (a.folderId && (!this.folders.includes(a.folderId) || this.treeFailed))) {
      this.hit('Each submission must use the chosen and verified folder');
    }
    const ids = new Set();
    if (++this.pressCount > 1 || a.items.length > 2000) this.hit('A press must submit once within the batch limit');
    for (const i of a.items) {
      const row = this.seen.get(i.sessionId);
      if (ids.has(i.sessionId)) this.hit('Batch IDs must be unique');
      ids.add(i.sessionId);
      if (!checked.has(i.sourceId)) this.hit('The transcript source must be checked');
      if (row && (!row.cwdExists || !row.sizeBytes || row.maybeRunning && a.mode === 'in-place')) this.hit('Every submitted candidate must be eligible in the chosen mode');
      if (warnings.some((w: Props) => w.sessionId === i.sessionId && (w.kind === 'folder_gone' || w.kind === 'may_be_running' && a.mode === 'in-place'))) this.hit('The latest preview must permit every submitted session');
      const history = this.seenHistory.get(i.sessionId);
      if (history && history !== '[]' && this.observedConfirmation?.get(i.sessionId) !== history) this.hit('A repeat import requires confirmation of its current history');
      const log = this.heldHistory.get(i.sessionId);
      if (log && log !== '[]' && !this.observedConfirmation?.has(i.sessionId)) this.hit('A counted job requires confirmation before submission');
    }
  }
  reply(id: string, a: Props, pick: string, addName: string): any {
    if (id === 'profile_list') return {
      profiles: []
    };
    if (id === 'ui_list_tree') return this.treeFailed
      ? { ok: false, error: { code: 'failed', message: 'Folder list unavailable.' } }
      : { nodes: this.folders.map(id => ({ id, kind: 'folder', title: id })) };
    if (id === 'import_targets') return {
      profiles: ['own', 'other'].map(id => ({
        id,
        own: id === 'own',
        name: id,
        colour: ''
      }))
    };
    if (id === 'import_sources') {
      this.sourceGeneration++;
      return {
        sources: [...this.places].filter(p => !this.disabledPlaces.has(p)).map(sourceId => ({
          sourceId,
          kind: sourceId === 'desktop' ? 'desktop' : 'claude',
          folderName: sourceId,
          sessionCount: 3
        }))
      };
    }
    if (id === 'import_places_get') return {
      places: [...this.places].map(placeId => ({
        placeId,
        path: '/' + placeId,
        kind: 'folder',
        origin: 'user',
        enabled: !this.disabledPlaces.has(placeId)
      }))
    };
    if (id === 'import_place_add') {
      if (pick === 'fail') return {
        ok: false,
        error: {
          code: 'failed',
          message: 'Picker failed.'
        }
      };
      if (pick === 'cancel') return {
        cancelled: true
      };
      this.places.add(addName);
      return {
        place: {
          placeId: addName,
          path: '/' + addName,
          kind: 'folder',
          origin: 'user',
          enabled: true
        }
      };
    }
    if (id === 'import_place_set') {
      if (a.enabled) this.disabledPlaces.delete(a.placeId);
      else this.disabledPlaces.add(a.placeId);
      return { place: { placeId: a.placeId, enabled: a.enabled } };
    }
    if (id === 'import_place_remove') return {
      removed: this.places.delete(a.placeId)
    };
    if (id === 'import_candidates') return this.rows(a);
    if (id === 'import_preview') return {
      warnings: a.items.flatMap((i: Props) => {
        const row = this.facts.find(r => r.sessionId === i.sessionId)!;
        return [...(!row.cwdExists || !row.sizeBytes ? ['folder_gone'] : []), ...(row.maybeRunning ? ['may_be_running'] : [])].map(kind => ({
          sessionId: row.sessionId,
          kind,
          detail: kind === 'folder_gone' ? 'The working directory is unavailable.' : 'The transcript changed in the last two minutes.'
        }));
      })
    };
    if (id === 'import_log') {
      const rows = this.jobs.slice().reverse();
      if (!a.importIds) return {
        rows: rows.filter(r => r.targetProfile === 'own' || r.sourceFolder === '/cli').slice(0, PAGE).map(r => ({
          ...r
        }))
      };
      return {
        rows: rows.filter(r => a.importIds.includes(r.importId)).map(({
          importId,
          state,
          newSessionId,
          requestedAt,
          targetProfile
        }) => ({
          importId,
          state,
          newSessionId,
          requestedAt,
          targetProfile
        }))
      };
    }
    if (id === 'import_run') {
      if (this.refuseNextRun) {
        this.refuseNextRun = false;
        return { ok: false, error: { code: 'failed', message: 'The import could not be queued.' } };
      }
      const rows = a.items.map((i: Props) => this.facts.find(r => r.sessionId === i.sessionId)!);
      if (rows.some((r: Props) => !r.cwdExists || !r.sizeBytes || r.maybeRunning && a.mode === 'in-place')) return {
        ok: false,
        error: {
          code: 'invalid_input',
          message: 'folder_gone'
        }
      };
      const jobs = rows.map((r: Props) => this.job('job-' + (this.revision + 1), r, 'pending', a.targetProfileId));
      for (const j of jobs) {
        this.jobs.push(j);
        this.jobIds.add(j.importId);
      }
      return {
        importIds: jobs.map((j: Props) => j.importId)
      };
    }
    if (id === 'import_stop') {
      const j = this.jobs.find(r => r.importId === a.importId && r.state === 'pending');
      if (j) j.state = 'cancelled';
      return {
        stopped: !!j
      };
    }
    if (id === 'import_log_remove') {
      const before = this.jobs.length;
      this.jobs = this.jobs.filter(r => !a.importIds.includes(r.importId) || ['pending', 'running'].includes(r.state));
      return {
        removed: before - this.jobs.length
      };
    }
    throw Error('Unhandled command ' + id);
  }
  addName = 'cli';
  invoke(id: string, args: Props, rid?: string) {
    const name = inputName(id, args);
    this.calls.push({ name, args });
    if (!this.open && ['import_candidates', 'import_preview', 'status', 'import_log'].includes(name)) this.hit('A closed dialog must stop requesting data', name);
    if (id === 'import_run') this.checkRun(args);
    const writes = ['import_run', 'import_stop', 'import_log_remove', 'import_place_add', 'import_place_remove', 'import_place_set'].includes(id);
    const pick = this.pick,
      addName = this.addName;
    const captured = writes ? undefined : this.reply(id, args, pick, addName);
    const epoch = this.epoch;
    const generation = this.eventGeneration;
    if (name === 'import_log') this.pending.filter(p => p.name === 'import_log' || p.name === 'status').forEach(p => {
      p.superseded = true;
    });
    return new Promise(resolve => {
      const req: Request = {
        name,
        args,
        epoch,
        rid,
        cancelled: false,
        superseded: false,
        finish: fail => {
          this.deliveries++;
          const value = writes && !fail ? this.reply(id, args, pick, addName) : captured;
          const obsolete = epoch !== this.epoch || !this.open || req.cancelled || req.superseded;
          if (!obsolete && name === 'import_run') {
            if (value?.error?.message === 'The import could not be queued.') {
              this.runRefused = true;
              this.acceptedRetry = false;
            } else if (value?.importIds?.length) {
              this.acceptedRetry = this.runRefused;
              this.runRefused = false;
            }
          }
          if (!obsolete && name === 'import_candidates') {
            this.lastScanFailed = fail;
            if (!fail) this.checkedGeneration = generation;
            if (!fail) for (const r of value.items) {
              this.seen.set(r.sessionId, r);
              this.seenAt.set(r.sessionId, generation);
              this.seenHistory.set(r.sessionId, JSON.stringify(r.imports));
            }
          }
          if (!obsolete && name === 'import_sources') this.lastScanFailed = fail;
          if (!obsolete && !fail && name === 'import_log') {
            this.heldHistory.clear();
            for (const j of value.rows) if (countStates.has(j.state)) this.heldHistory.set(j.sourceSessionId, j.state);
          }
          resolve(fail ? {
            ok: false,
            error: {
              code: 'failed',
              message: 'Read failed.'
            }
          } : value.ok === false ? value : {
            ok: true,
            value
          });
        }
      };
      const holdFirstCursor = name === 'import_candidates' && args.cursor?.endsWith('~') && this.hold.delete('first-cursor reply');
      if (holdFirstCursor || this.hold.delete(name)) this.pending.push(req);
      else req.finish(false);
    });
  }
  snapshot() {
    if (!this.open) return 'closed';
    const c = this.items();
    return JSON.stringify([c.rows, c.selected, this.warning().warnings, this.button().children, this.footerText(), this.controls.filter(c => c.props.tone === 'danger').map(c => [].concat(c.props.children).filter(x => typeof x === 'string'))]);
  }
  footerText() {
    return this.controls.filter(c => c.type === 'p' && c.props.role === 'status').map(c => [].concat(c.props.children).join(''));
  }
  check() {
    if (!this.open) return;
    const b = this.button();
    if (this.chosenFolder && !this.folders.includes(this.chosenFolder) && !b.disabled) {
      this.hit('Import must wait for another destination when the chosen folder is gone');
    }
    if (this.acceptedRetry && this.controls.some(c => c.props.tone === 'danger' && c.props.children === 'The import could not be queued.')) {
      this.hit('A successful retry must clear the queue refusal');
    }
    const selected = this.items().selected;
    const warnings = this.warning().warnings;
    const checkedSources = this.checked();
    if (selected.some((row: Props) => !checkedSources.has(row.sourceId))) this.hit('Selected transcripts must belong to checked sources');
    if (warnings.some((warning: Props) => !selected.some((row: Props) => row.sessionId === warning.sessionId))) this.hit('Warnings must refer to selected sessions');
    const eligible = selected.filter((s: Props) => {
      const row = this.seen.get(s.sessionId) ?? s;
      return row.cwdExists && row.sizeBytes && !warnings.some((w: Props) => w.sessionId === s.sessionId && w.kind === 'folder_gone');
    });
    const waiting = this.pending.some(r => !r.cancelled && r.epoch === this.epoch && ['import_candidates', 'import_sources'].includes(r.name));
    const scanning = this.controls.some(c => c.type === Button && c.props.children === 'Cancel scan');
    if (!b.disabled && selected.some((r: Props) => this.seenAt.get(r.sessionId) !== this.eventGeneration)) this.hit('Every selection needs current history before Import enables', 'Import enabled before selected history was rechecked');
    if ((waiting || this.lastScanFailed || scanning || this.checkedGeneration !== this.eventGeneration) && !b.disabled) this.hit('Import must wait for a successful scan');
    const text = b.children;
    if (text.startsWith('Import ') && Number(text.split(' ')[1]) !== eligible.length) this.hit('The button count must match eligible sessions', text + ' with ' + eligible.length + ' eligible');
    if (text === 'Confirm import') {
      const count = eligible.filter((r: Props) => (this.seen.get(r.sessionId) ?? r).imports.length).length;
      if (!this.footerText().some(t => t.startsWith(count + ' of these'))) this.hit('The repeat question must count earlier imports');
    }
  }
  async perform(action: Action) {
    this.signal.throwIfAborted();
    const before = this.deliveries;
    act(() => this.actOn(action));
    // A reply can start another request from a promise continuation.
    if (this.deliveries !== before || action.kind === 'clock') await act(async () => {});
  }

  actOn({ kind, n }: Action) {
    const c = this.controls;
    const btn = (cs: Control[], title: string) => cs.filter(p => p.type === Button && p.props.children === title);
    const choose = <T>(items: T[]): T | undefined => items[n % items.length];
    const click = (p?: Control, detail = 1) => {
      if (p && !p.props.disabled && !p.props.loading) {
        p.props.onClick({ detail });
      }
    };
    if (['tree-fail', 'tree-refresh', 'folder-remove'].includes(kind)) {
      this.treeFailed = kind === 'tree-fail';
      if (kind === 'folder-remove') this.folders = this.folders.filter(id => id !== (this.chosenFolder || 'folder'));
      this.listeners.forEach(listener => listener({ type: 'tree.changed' }));
      return;
    }
    if (kind === 'refuse-next') {
      this.refuseNextRun = true;
      return;
    }
    if (kind.startsWith('job-')) {
      const nextState = kind.slice(4);
      const selected = this.open ? this.items().selected : [];
      const row = choose<Props>(selected.length ? selected : this.facts.slice(0, 9));
      if (!row) return;
      let job = this.jobs.find(r => r.sourceSessionId === row.sessionId &&
        (nextState === 'running' || nextState === 'cancelled' ? r.state === 'pending' : r.state === 'running'));
      if (nextState === 'pending') {
        job = this.job('external-' + this.revision, row, 'pending');
        this.jobs.push(job);
      } else if (job) {
        job.state = nextState;
        if (nextState === 'failed') job.error = 'copy_failed';
      }
      if (job) this.fire([job.importId]);
      return;
    }
    if (kind.startsWith('hold ')) {
      this.hold.add(kind.slice(5));
      return;
    }
    if (kind === 'reply' || kind === 'fail') {
      if (!this.pending.length) return;
      const i = n % this.pending.length;
      const r = this.pending.splice(i, 1)[0]!;
      const stale = r.cancelled || r.superseded || r.epoch !== this.epoch || !this.open;
      this.stale = stale && ['import_candidates', 'import_preview', 'import_sources', 'import_log', 'status'].includes(r.name);
      r.finish(kind === 'fail');
      return;
    }
    if (kind === 'clock') {
      vi.advanceTimersByTime([0, 16, 32, 181, 400][n % 5]!);
      return;
    }
    if (['gone', 'empty', 'running', 'counted', 'counted-visible', 'event', 'unrelated'].includes(kind)) {
      const r = this.facts[n % Math.min(this.facts.length, 9)]!;
      if (kind === 'gone') r.cwdExists = !r.cwdExists;
      if (kind === 'empty') r.sizeBytes = r.sizeBytes ? 0 : 10;
      if (kind === 'running') r.maybeRunning = !r.maybeRunning;
      if (kind === 'counted' || kind === 'counted-visible') {
        const affected = kind === 'counted' ? r : choose<Props>(this.items().rows.filter((row: Props) => row.cwdExists && row.sizeBytes));
        if (!affected) return;
        const j = this.job('external-' + this.revision, affected, 'imported');
        this.jobs.push(j);
        this.fire([j.importId]);
      }
      if (kind === 'event') {
        const j = choose(this.jobs.filter(j => ['pending', 'running'].includes(j.state)));
        if (j) {
          j.state = j.state === 'pending' ? 'running' : 'imported';
          this.fire([j.importId]);
        } else this.fire();
      }
      if (kind === 'unrelated') this.fire();
      return;
    }
    if (!this.open) return;
    const b = this.button();
    const table = this.items();
    if (['import', 'confirm', 'double', 'key'].includes(kind)) {
      const asksForConfirm = b.children === 'Confirm import';
      if (b.disabled || (kind !== 'double' && (kind === 'import') === asksForConfirm)) return;
      if (!asksForConfirm) this.askedScope = this.confirmationScope();
      this.pressCount = 0; // Each native click is one press. A double-click delivers two.
      this.observedConfirmation = b.children === 'Confirm import' && !this.doubleFollowup ? new Map(this.seenHistory) : undefined;
      click({
        type: Button,
        props: b
      }, this.doubleFollowup ? 2 : kind === 'key' ? 0 : 1);
      this.observedConfirmation = undefined;
      return;
    }
    if (kind === 'stop' || kind === 'forget') {
      click(choose(btn(this.historyControls, kind === 'stop' ? 'Stop' : 'Forget')));
      return;
    }
    if (c.some(p => p.type === 'fieldset' && p.props.disabled)) return;
    if (kind === 'source') {
      const p = choose(c.filter(p => p.type === Checkbox && sourceNames.includes(p.props.label)));
      if (p) p.props.onCheckedChange(!p.props.checked);
    } else if (kind === 'hide-imported' || kind === 'hide-archived' || kind === 'mode') {
      const label = kind === 'mode' ? 'Continue the same session' : kind === 'hide-imported' ? 'Hide sessions already imported' : 'Hide archived desktop sessions';
      const p = c.find(p => p.type === Checkbox && p.props.label === label)!;
      if (!p.props.disabled) p.props.onCheckedChange(!p.props.checked);
    } else if (kind === 'select') {
      const row = choose<Props>(table.rows.filter((r: Props) => r.cwdExists && r.sizeBytes));
      if (row && (table.selected.length < 2000 || table.selected.some((s: Props) => s.sessionId === row.sessionId))) {
        table.toggle(row);
      }
    } else if (kind === 'shown') {
      table.selectShown();
    } else if (kind === 'clear') {
      table.clear();
    } else if (kind === 'target') {
      const p = c.find(p => p.type === TargetSelect)!.props;
      const v = choose<Props>(p.profiles);
      if (v && p.value !== v.id) {
        this.chosenFolder = '';
        p.choose(v.id);
      }
    } else if (kind === 'folder') {
      const p = c.find(p => p.props.options && p.props.onValueChange)?.props;
      const option = p && choose<Props>(p.options.filter((option: Props) => !option.disabled));
      if (p && option) {
        this.chosenFolder = option.value;
        p.onValueChange(option.value);
      }
    } else if (kind === 'folder-title' || kind === 'query') {
      const p = c.find(p => p.type === TextField && p.props.label === (kind === 'query' ? 'Search titles' : 'New folder title'));
      if (p) p.props.onChange({
        target: {
          value: kind === 'query' ? ['', 'Blue', 'Green'][n % 3] : ['', 'New'][n % 2]
        }
      });
    } else if (kind === 'places') {
      click(btn(c, 'Places…')[0]);
    } else if (kind === 'toggle-place') {
      if (!c.some(p => p.type === Places) || this.placeControls.some(p => p.type === 'fieldset' && p.props.disabled)) return;
      const place = choose(this.placeControls.filter(p => p.type === Checkbox));
      if (place) place.props.onCheckedChange(!place.props.checked);
    } else if (['add', 'cancel-picker', 'failed-picker', 'remove'].includes(kind)) {
      if (!c.some(p => p.type === Places) || this.placeControls.some(p => p.type === 'fieldset' && p.props.disabled)) return;
      this.pick = kind === 'failed-picker' ? 'fail' : kind === 'cancel-picker' ? 'cancel' : 'ok';
      this.addName = sourceNames[n % 3]!;
      click(choose(btn(this.placeControls, kind === 'remove' ? 'Remove' : 'Add folder…')));
    } else if (['next', 'first', 'retry', 'cancel-scan'].includes(kind)) {
      const titles: Record<string, string[]> = {
        next: ['Next sessions'],
        first: ['First sessions'],
        retry: ['Retry scan', 'Scan again'],
        'cancel-scan': ['Cancel scan']
      };
      click(titles[kind]!.flatMap(t => btn(c, t))[0]);
    }
  }
}
const vocabulary = [
  'tree-fail tree-refresh folder-remove',
  'job-pending job-running job-imported job-failed job-cancelled refuse-next toggle-place',
  'source source source query hide-archived hide-imported next first select select shown clear',
  'target folder folder-title mode import import confirm double key stop forget places add remove',
  'cancel-picker failed-picker cancel-scan retry event unrelated counted gone empty running close reopen reply reply fail clock clock',
].join(' ').split(' ');
const replyKinds = ['import_candidates', 'import_sources', 'import_preview', 'import_log', 'status', 'import_run', 'import_place_add', 'import_place_remove', 'import_stop', 'import_log_remove', 'import_place_set'];
const draw = (x: string[], u: number) => x[Math.floor(x.length * u)]!;
function generate(r: Rig, rand: () => number): Action {
  let menu = vocabulary;
  if (!r.open) menu = ['reopen', 'reopen', 'reply', 'fail', 'clock', 'event'];
  else {
    if (r.pending.length && rand() < 0.28) menu = ['reply', 'reply', 'reply', 'fail', 'close', 'source', 'unrelated', 'query', 'clock'];
    else if (r.button().children === 'Confirm import' && rand() < 0.6) menu = ['clock', 'confirm', 'double', 'key', 'target', 'counted', 'unrelated'];
    else if (r.button().disabled && r.items().selected.length && rand() < 0.3) menu = ['clock', 'clock', 'reply', 'event', 'source'];
    else if (!r.button().disabled && rand() < 0.29) menu = ['import', 'import', 'import', 'confirm', 'double', 'key'];
    else if (r.items().rows.length && !r.items().selected.length && rand() < 0.25) menu = ['select', 'shown', 'select', 'next'];
  }
  const kind = rand() < 0.14 ? 'hold ' + draw(replyKinds, rand()) : draw(menu, rand());
  return { kind, n: Math.floor(rand() * 96) };
}
function withRig(seed: number, run: (rig: Rig) => Promise<void>) {
  const signal = state.signal!;
  signal.throwIfAborted();
  const rig = new Rig(seed, signal);
  state.rig = rig;
  state.work = run(rig).finally(() => rig.cleanup());
  return state.work;
}

async function sequence(seed: number, replay?: Action[]) {
  const rand = random(seed);
  const length = replay?.length ?? 30 + Math.floor(rand() * 31);
  // Some seeds start on a full page and explore a history failure followed by navigation.
  const row = Math.floor(rand() * 3);
  const route = seed % 48 === 0 ? refreshingSelection(row) : seed % 24 === 0 ? failedHistory(row) : [];
  const actions: Action[] = [];
  await withRig(seed, async r => {
    await r.mount();
    r.check();
    for (let i = 0; i < length; i++) {
      r.signal.throwIfAborted();
      const a = replay?.[i] ?? route[i] ?? generate(r, rand);
      const reply = a.kind === 'fail' || a.kind === 'reply' ? r.pending[a.n % r.pending.length] : undefined;
      if (replay && actions.at(-1)?.kind === 'close' && a.kind === 'reply') {
        expect(reply?.name, 'The closed dialog has a held command reply').toBe(replay.find(a => a.kind.startsWith('hold '))?.kind.slice(5));
      }
      const pendingRead = r.pending.some(p => !p.cancelled && !p.superseded && p.epoch === r.epoch && p.name === 'import_candidates');
      const selectedBefore = r.open && pendingRead && ['select', 'shown'].includes(a.kind)
        ? r.items().selected.map((row: Props) => row.sessionId) : undefined;
      const before = reply && (reply.cancelled || reply.superseded || reply.epoch !== r.epoch || !r.open) ? r.snapshot() : undefined;
      r.stale = false;
      actions.push(a);
      if (a.kind === 'close') await r.close();
      else if (a.kind === 'reopen' && !r.open) {
        await r.mount();
        expect(r.items().selected, 'Reopening clears the selection').toEqual([]);
        expect(r.button().children).toBe('Import 0 sessions');
      } else if (a.kind === 'double' && r.open && !r.button().disabled) {
        await r.perform(a);
        r.signal.throwIfAborted();
        await act(async () => {
          vi.advanceTimersByTime(65);
        });
        r.doubleFollowup = true;
        await r.perform(a);
        r.doubleFollowup = false;
      } else await r.perform(a);
      if (selectedBefore) expect(r.items().selected.map((row: Props) => row.sessionId), 'Selection stays fixed during a page read').toEqual(selectedBefore);
      if (r.stale && before !== undefined && before !== r.snapshot()) r.hit('A stale reply must preserve the visible dialog', reply!.name);
      r.check();
      if (r.violations.size) {
        const trace = actions.map(({ kind, n }) => kind + '(' + n + ')').join(' > ');
        expect([...r.violations], 'Dialog invariants for seed ' + seed + ' after ' + trace).toEqual([]);
      }
    }
  });
}
const step = (kind: string, n = 0): Action => ({ kind, n });
const failedHistory = (row: number) => [
  step('clock', 4), step('select', row), step('clock', 4), step('hold import_candidates'),
  step('counted', row), step('clock', 4), step('fail'), step('next'), step('clock', 4), step('import'),
];
const refreshingSelection = (row: number) => [
  step('clock', 4), step('select'), step('next'), step('hold first-cursor reply'),
  step('counted-visible', row), step('clock', 4), step('select', row), step('reply'), step('clock', 4), step('import'),
];

const originalApi = Object.getOwnPropertyDescriptor(window, 'api');
beforeEach(({ signal }) => {
  state.signal = signal;
  sessionStorage.clear();
  closeDialog();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(initialTime);
});
afterEach(async () => {
  // A timeout can abort the test while React is flushing an action. Wait for its unmount.
  if (state.work) await Promise.allSettled([state.work]);
  delete state.work;
  delete state.signal;
  delete state.rig;
  closeDialog();
  sessionStorage.clear();
  if (originalApi) Object.defineProperty(window, 'api', originalApi);
  else Reflect.deleteProperty(window, 'api');
  vi.clearAllTimers();
  vi.useRealTimers();
});

it.each([
  { seed: 86257, name: 'clears a refusal after a successful retry', actions: [
    step('refuse-next', 52), step('select', 10), step('clock', 35), step('clock', 63), step('import', 89), step('clock', 68), step('import', 94),
  ] },
  { seed: 138, name: 'selects only checked transcript sources', actions: [step('source', 78), step('shown', 92), step('clock', 90), step('clock', 43), step('import', 38)] },
  { seed: 24, name: 'checks off-page history after a failed refresh', actions: failedHistory(1) },
  { seed: 48, name: 'freezes selection while reading other pages', actions: refreshingSelection(1) },
  { seed: 379, name: 'drops a row refused by preview', actions: [step('clock', 82), step('shown', 8), step('empty', 88), step('clock', 64), step('double', 90)] },
  { seed: 21, name: 'ignores a Stop reply after close', actions: [step('hold import_stop'), step('stop'), step('close'), step('reply')] },
  { seed: 21, name: 'ignores a preview reply after close', actions: [step('clock', 4), step('hold import_preview'), step('shown'), step('clock', 4), step('close'), step('reply')] },
  { seed: 21, name: 'ignores a status reply after close', actions: [step('clock', 4), step('select'), step('clock', 4), step('hold status'), step('import'), step('close'), step('reply')] },
  { seed: 21, name: 'ignores a Forget reply after close', actions: [step('hold import_log_remove'), step('forget'), step('close'), step('reply')] },
])('$name (seed $seed)', async ({ seed, actions }) => sequence(seed, actions));

declare const process: { env: { AGIDE_SEQUENCE_RUNS?: string } };
const requested = Number(process.env.AGIDE_SEQUENCE_RUNS);
const defaultRuns = 300;
const runs = Number.isSafeInteger(requested) && requested > defaultRuns ? requested : defaultRuns;
const chunkSize = 50;
for (let first = 1; first <= runs; first += chunkSize) {
  const last = Math.min(first + chunkSize - 1, runs);
  it(`checks selection, history, submission and late replies for seeds ${first} through ${last}`, async ({ signal }) => {
    for (let seed = first; seed <= last; seed++) {
      signal.throwIfAborted();
      await sequence(seed);
    }
  }, 60_000);
}

it('limits selection and one submission across eleven full or partial pages', async () => {
  await withRig(1, async rig => {
    rig.jobs = [];
    rig.facts = Array.from({
      length: 2005
    }, (_, i) => ({
      ...rig.facts[0],
      sessionId: rowId(i),
      title: 'Row ' + i,
      lastActiveAt: time(3000 - i)
    }));
    await rig.mount();
    for (let page = 0; page < 11; page++) {
      await rig.perform(step('shown', 0));
      rig.check();
      if (page < 10) {
        await rig.perform(step('next', 0));
        rig.check();
      }
    }
    await rig.perform(step('clock', 4));
    expect(rig.button().children).toBe('Import 2000 sessions');
    await rig.perform(step('import', 0));
    rig.check();
    expect(rig.jobs).toHaveLength(2000);
    expect(new Set(rig.jobs.map(job => job.sourceSessionId)).size).toBe(2000);
    expect(rig.pressCount).toBe(1);
    expect([...rig.violations.keys()]).toEqual([]);
  });
});

async function withOpen(seed: number, test: (r: Rig) => Promise<void>, setup?: (r: Rig) => void) {
  await withRig(seed, async r => {
    setup?.(r);
    await r.mount();
    await idle(r);
    await test(r);
    expect([...r.violations], 'The dialog satisfies each submission and refresh rule').toEqual([]);
  });
}

async function idle(r: Rig) {
  for (let i = 0; i < 3; i++) await r.perform(step('clock', 4));
}

const idsOf = (rows: Props[]) => rows.map(row => row.sessionId);
const called = (r: Rig, name: string) => r.calls.filter(c => c.name === name).map(c => c.args);

it('requires a new question when a second id joins a repeat import', async () => {
  await withOpen(84, async r => {
    await r.perform(step('hide-imported'));
    await r.perform(step('select', 3));
    await idle(r);
    await r.perform(step('import'));
    expect(r.button().children).toBe('Confirm import');
    await idle(r);
    const confirmedIds = idsOf(r.items().selected);
    await r.perform(step('select', 1));
    expect(r.items().selected, 'The selection includes the additional session').toHaveLength(2);
    await idle(r);
    expect(r.button().children).toBe('Import 2 sessions');
    await r.perform(step('confirm'));
    await r.perform(step('import'));
    expect(called(r, 'import_run'), 'The original confirmation does not cover the added session').toEqual([]);
    await idle(r);
    await r.perform(step('confirm'));
    expect(idsOf(called(r, 'import_run')[0]!.items), 'The new confirmation covers both sessions').toEqual([...confirmedIds, rowId(1)]);
  });
});

it('target and mode changes disregard older previews even when delivered last', async () => {
  await withOpen(7, async r => {
    await r.perform(step('hold import_preview'));
    await r.perform(step('select'));
    await idle(r);
    const first = r.pending[0]!;
    expect(first.name).toBe('import_preview');
    await r.perform(step('target', 1));
    await r.perform(step('mode'));
    await r.perform(step('running', 0));
    await idle(r);
    expect(r.warning().warnings.map((w: Props) => w.kind)).toEqual(['may_be_running']);
    const stateBefore = r.snapshot();
    await r.perform(step('reply'));
    expect(r.snapshot(), 'An older preview preserves the current dialog').toBe(stateBefore);
    await r.perform(step('import'));
    expect(called(r, 'import_run')).toMatchObject([{ targetProfileId: 'other', mode: 'fork' }]);
  });
});

it.each(['add', 'cancel-picker', 'failed-picker', 'remove', 'toggle-place'])('%s during refresh discards only invalid selections and cursors', async kind => {
  await withOpen(12, async r => {
    await r.perform(step('select'));
    await r.perform(step('next'));
    await r.perform(step('places'));
    await r.perform(step('hold import_candidates'));
    await r.perform(step('unrelated'));
    await idle(r);
    const read = r.pending.find(p => p.name === 'import_candidates')!;
    expect(read.args.cursor, 'The refresh reads a retained page').toBeTruthy();
    const sourceReads = called(r, 'import_sources').length;
    await r.perform(step(kind));
    const replaced = !['cancel-picker', 'failed-picker'].includes(kind);
    expect(read.cancelled, 'Only a change of places cancels the outstanding page read').toBe(replaced);
    expect(called(r, 'import_sources').length - sourceReads, 'A change of places reads the sources again').toBe(replaced ? 1 : 0);
    await r.perform(step('reply'));
    await idle(r);
    const gone = ['remove', 'toggle-place'].includes(kind);
    expect(idsOf(r.items().selected), 'The selection follows the available places').toEqual(gone ? [] : [rowId(0)]);
    expect(r.checked().has('cli'), 'The source stays checked while its place is available').toBe(!gone);
  });
});

it('Stop and Forget overlap refresh, and selected jobs reach each terminal state', async () => {
  await withOpen(93, async r => {
    await r.perform(step('hide-imported'));
    await r.perform(step('select', 1));
    const id = rowId(1);
    const event = async (kind: string) => {
      await r.perform(step('job-' + kind));
      await idle(r);
      expect(r.jobs.at(-1)?.state).toBe(kind);
      expect(r.jobs.at(-1)?.sourceSessionId).toBe(id);
      expect((r.items().selected[0] as Props).imports.length).toBe(r.history(id).length);
    };
    await event('pending');
    await event('running');
    await event('failed');
    await event('pending');
    await event('running');
    await event('imported');
    await event('pending');
    const pending = r.jobs.at(-1)!.importId;
    await r.perform(step('hold import_candidates'));
    await r.perform(step('unrelated'));
    await idle(r);
    await r.perform(step('stop'));
    expect(r.jobs.find(j => j.importId === pending)?.state, 'Stop cancels the pending job').toBe('cancelled');
    await r.perform(step('forget'));
    expect(r.jobs.find(j => j.importId === pending), 'Forget removes the cancelled job').toBeUndefined();
    await r.perform(step('reply'));
    await idle(r);
    expect(r.items().selected[0].imports, 'The selection reflects the history after Forget').toEqual(r.history(id));
    expect(called(r, 'import_run')).toHaveLength(0);
  });
});

it('reopening resets the question, selected rows, filters and page cursors', async () => {
  await withOpen(12, async r => {
    await r.perform(step('hide-imported'));
    await r.perform(step('select', 3));
    await r.perform(step('next'));
    await idle(r);
    await r.perform(step('import'));
    expect(r.button().children).toBe('Confirm import');
    const readsBeforeClose = called(r, 'import_candidates').length;
    await r.close();
    await r.mount();
    await idle(r);
    expect(called(r, 'import_candidates')[readsBeforeClose]).toMatchObject({ hideImported: true });
    expect(called(r, 'import_candidates')[readsBeforeClose]?.cursor, 'A reopened dialog starts on the first page').toBeUndefined();
    expect(r.items().selected).toEqual([]);
    expect(r.button().children).toBe('Import 0 sessions');
  });
});

it('reconciles a new query during a later-page refresh of 2005 candidates', async () => {
  await withOpen(12, async r => {
    for (let i = 0; i < 5; i++) {
      await r.perform(step('shown'));
      await r.perform(step('next'));
    }
    expect(r.items().selected).toHaveLength(1000);
    await r.perform(step('hold import_candidates'));
    await r.perform(step('unrelated'));
    await idle(r);
    const stale = r.pending[0]!;
    await r.perform(step('query', 1));
    await idle(r);
    expect(stale.cancelled, 'A new query cancels the held page read').toBe(true);
    await r.perform(step('reply'));
    expect(r.items().selected).toHaveLength(500);
    while (true) {
      await r.perform(step('shown'));
      const next = r.controls.find(c => c.type === Button && c.props.children === 'Next sessions');
      if (!next) break;
      await r.perform(step('next'));
    }
    await idle(r);
    await r.perform(step('import'));
    expect(called(r, 'import_run')).toHaveLength(1);
    const ids = idsOf(called(r, 'import_run')[0]!.items);
    expect(new Set(ids)).toEqual(new Set(r.facts.filter(f => f.title.startsWith('Blue')).map(f => f.sessionId)));
  }, r => {
    r.jobs = [];
    r.facts = Array.from({ length: 2005 }, (_, i) => ({
      ...r.facts[0], sessionId: rowId(i),
      title: (i % 2 ? 'Blue ' : 'Green ') + i, lastActiveAt: time(3000 - i),
    }));
  });
});

it('retries only the refused tail after a first batch was accepted', ({ signal }) => {
  state.work = checkBatchRetry(signal);
  return state.work;
});

async function checkBatchRetry(signal: AbortSignal) {
  const initial = Array.from({ length: IMPORT_BATCH_MAX + 1 }, (_, i) => ({
    sourceId: 'cli', sessionId: rowId(i), title: String(i), titleFrom: 'custom' as const,
    cwd: '/fixture', cwdExists: true, entrypoint: 'cli' as const, sizeBytes: 1,
    lastActiveAt: time(i), maybeRunning: false, accountFrom: 'folder' as const, imports: [],
  }));
  const attempts: string[][] = [];
  const accepted: string[] = [];
  installFakeApi({ import_preview: { warnings: [] }, import_run: ({ items }: Props) => {
    const ids = idsOf(items);
    attempts.push(ids);
    if (attempts.length === 2) return { ok: false, error: { code: 'failed', message: 'Queue busy.' } };
    accepted.push(...ids);
    return { importIds: ids.map(id => 'job-' + id) };
  } });
  const first = vi.fn();
  const fail = vi.fn();
  const queued = vi.fn();
  const target = { id: 'own', own: true, colour: '', name: 'Own' };
  const hook = await renderHook(() => {
    const [selected, setSelected] = useState<ImportCandidate[]>(initial);
    return useImport(target, queued, fail, { selected, setSelected,
      sourceIds: sourceNames, historyReady: true, isCurrent: () => true, first, removeMissing: vi.fn() });
  });
  async function press() {
    signal.throwIfAborted();
    await act(async () => vi.advanceTimersByTimeAsync(400));
    signal.throwIfAborted();
    await act(async () => hook.current().submit());
  }
  try {
    await press();
    expect(attempts.map(ids => ids.length), 'The first press splits the selection at the batch limit').toEqual([IMPORT_BATCH_MAX, 1]);
    expect(first, 'A refused batch refreshes the candidates').toHaveBeenCalledOnce();
    expect(hook.current().submissionError, 'The refused batch reports the queue error').toBe('Queue busy.');
    expect(idsOf(hook.current().selected), 'The refused tail remains selected').toEqual([rowId(IMPORT_BATCH_MAX)]);
    await press();
    expect(attempts.slice(2), 'The retry sends only the unaccepted batch').toEqual([[rowId(IMPORT_BATCH_MAX)]]);
    expect(accepted, 'Every session reaches the queue').toEqual(initial.map(row => row.sessionId));
    expect(new Set(accepted).size, 'Each session is accepted once across both presses').toBe(accepted.length);
  } finally { await hook.unmount(); }
}

it('submits the chosen folder after its tree read recovers', async () => {
  await withOpen(12, async r => {
    await r.perform(step('select'));
    await r.perform(step('folder', 1));
    await r.perform(step('tree-fail'));
    await r.perform(step('tree-refresh'));
    await idle(r);
    await r.perform(step('import'));
    expect(called(r, 'import_run'), 'The recovered tree permits the queued selection').toHaveLength(1);
  });
});

it('blocks submission after a tree read shows the chosen folder is gone', async () => {
  await withOpen(12, async r => {
    await r.perform(step('select'));
    await r.perform(step('folder', 1));
    await idle(r);
    await r.perform(step('folder-remove'));
    r.check();
    await r.perform(step('import'));
    expect(called(r, 'import_run'), 'A deleted destination receives no submissions').toEqual([]);
  });
});
