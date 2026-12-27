import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { REFS_PER_SESSION, type Label, type SessionRefsStore } from '../import/types';
import { scanTranscriptForRefs } from './scanTranscriptForRefs';

const ref = 'group/project#4';
const base: Label = { refKind: 'pr', refKey: ref, relation: 'mentioned', addedBy: 'scan',
  suppressed: false, inUserMessage: false, firstSeenAt: '2026-01-01' };

export function describeSessionRefsStoreContract(name: string, make: (notify: (id: string) => void) => { store: SessionRefsStore; close(): void }): void {
  describe(name, () => {
    let store: SessionRefsStore;
    let close: () => void;
    let notifications: { id: string; rows: Label[]; offset?: number }[];
    beforeEach(() => {
      notifications = [];
      ({ store, close } = make(id => {
        const offset = store.offsetOf(id);
        notifications.push({ id, rows: store.labelsOf(id), ...(offset && { offset: offset.offset }) });
      }));
    });
    afterEach(() => close());

    it('notifies once after committing changed rows and skips unchanged writes', () => {
      const checkpoint = { path: '/test/one', offset: 8, mtimeMs: 1 };
      const scan = { removed: [], updated: [base] };
      store.commitScan('s', scan, checkpoint);
      store.commitScan('s', scan, checkpoint);
      store.commitScan('s', { removed: [base], updated: [base] }, checkpoint);
      store.commitScan('s', { removed: [], updated: [] }, { ...checkpoint, offset: 9 });
      store.upsert('s', [base]);
      store.upsert('s', [{ ...base, addedBy: 'agent' }]);
      store.set('s', base);
      store.set('s', base);
      store.remove('s', ref, 'review');
      store.remove('s', ref, 'mentioned');
      store.remove('s', ref, 'mentioned');
      store.deleteSession('s');
      store.deleteSession('s');
      store.setOffset('other', checkpoint);
      store.deleteSession('other');
      expect(notifications).toEqual([
        { id: 's', rows: [base], offset: 8 },
        { id: 's', rows: [{ ...base, addedBy: 'agent' }], offset: 9 },
        { id: 's', rows: [{ ...base, addedBy: 'user' }], offset: 9 },
        { id: 's', rows: [{ ...base, addedBy: 'user', suppressed: true }], offset: 9 },
        { id: 's', rows: [] },
      ]);
    });

    it('merges evidence by strength and preserves first appearance and user text', () => {
      for (const addedBy of ['scan', 'agent', 'pr_link', 'user'] as const) {
        store.upsert('s', [{ ...base, refKey: ref.toUpperCase(), addedBy, inUserMessage: addedBy === 'agent' }]);
        store.upsert('s', [{ ...base, firstSeenAt: '2026-02-01' }]);
        expect(store.labelsOf('s')).toEqual([{ ...base, addedBy, inUserMessage: addedBy !== 'scan' }]);
      }
    });

    it('finds exact normalised references and relations, including a literal underscore', () => {
      store.upsert('a', [base, { ...base, relation: 'review' }]);
      store.upsert('b', [{ ...base, refKey: ref + '0' }]);
      store.upsert('c', [{ ...base, refKey: 'group/pro_ect#4' }]);
      expect(store.find({ ref: ref.toUpperCase() })).toEqual(['a']);
      expect(store.find({ ref: 'group/pro_ect#4' })).toEqual(['c']);
      expect(store.find({ ref: 'group/pro%ect#4' })).toEqual([]);
      expect(store.find({ relation: 'review' })).toEqual(['a']);
      expect(store.find({ ref, relation: 'created' })).toEqual([]);
    });

    it('indexes explicit Jira keys with a transcript stop prefix', () => {
      const key = 'RFC-' + 42;
      const label = { ...base, refKind: 'jira' as const, refKey: key.toLowerCase() };
      store.upsert('s', [label]);
      expect(store.find({ ref: key })).toEqual(['s']);
      store.remove('s', key.toLowerCase(), 'mentioned');
      expect(store.find({ ref: key })).toEqual([]);
      store.set('s', label);
      expect(store.labelsOf('s')).toEqual([{ ...label, refKey: key, addedBy: 'user' }]);
    });

    it('leaves an unknown removal empty and finds the first scan mention', async () => {
      expect(store.remove('s', ref.toUpperCase(), 'mentioned')).toEqual({ status: 'ok' });
      expect(store.labelsOf('s')).toEqual([]);
      const dir = mkdtempSync(join(realpathSync(tmpdir()), 'first-mention-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const path = join(dir, 's.jsonl');
      writeFileSync(path, JSON.stringify({ type: 'user', message: { content: ref } }) + '\n');
      expect(await scanTranscriptForRefs({ sessionId: 's', path, store })).toEqual({ status: 'ok' });
      expect(store.find({ ref })).toEqual(['s']);
    });

    it('preserves room for a hand edit after unknown removals', () => {
      for (let i = 0; i < 500; i++) {
        expect(store.remove('s', 's/r#' + (i + 1), 'mentioned')).toEqual({ status: 'ok' });
      }
      expect(store.set('s', base)).toEqual({ status: 'ok' });
      expect(store.labelsOf('s')).toEqual([{ ...base, addedBy: 'user' }]);
    });

    it('leaves a missing row empty when a hand edit requests suppression', () => {
      expect(store.set('s', { ...base, suppressed: true })).toEqual({ status: 'ok' });
      expect(store.labelsOf('s')).toEqual([]);
    });

    it('keeps removals across scans and supports an explicit hand edit', () => {
      store.upsert('a', [base]);
      store.remove('a', ref.toUpperCase(), 'mentioned');
      store.upsert('a', [{ ...base, addedBy: 'pr_link' }]);
      expect(store.labelsOf('a')).toMatchObject([{ suppressed: true }]);
      expect(store.find({})).toEqual([]);
      store.set('a', base);
      expect(store.labelsOf('a')).toMatchObject([{ addedBy: 'user', suppressed: false }]);
      expect(store.find({})).toEqual(['a']);
    });

    it('keeps the oldest rows at the cap and updates an existing row at capacity', () => {
      const labels = Array.from({ length: REFS_PER_SESSION + 1 }, (_, n) => ({ ...base, refKey: ref + n }));
      store.upsert('s', labels);
      store.upsert('s', [{ ...labels[0]!, addedBy: 'agent' }]);
      expect(store.labelsOf('s').map(l => l.refKey)).toEqual(labels.slice(0, -1).map(l => l.refKey));
      expect(store.labelsOf('s')[0]?.addedBy).toBe('agent');
    });

    it('admits stronger rows at capacity and keeps suppressed rows', () => {
      const scans = Array.from({ length: REFS_PER_SESSION }, (_, n) => ({ ...base, refKey: 's/r#' + n }));
      store.upsert('s', scans);
      store.remove('s', scans.at(-1)!.refKey, 'mentioned');
      store.upsert('s', [{ ...base, addedBy: 'agent' }]);
      store.set('s', { ...base, relation: 'review' });
      store.upsert('s', [{ ...base, relation: 'created', addedBy: 'pr_link' }]);
      const rows = store.labelsOf('s');
      expect(rows.filter(row => row.refKey === ref).map(row => row.addedBy), 'all stronger sources fit').toEqual(['agent', 'user', 'pr_link']);
      expect(rows.filter(row => row.suppressed), 'the removal survives displacement').toHaveLength(1);
      expect(rows.filter(row => row.refKey !== ref && !row.suppressed), 'the oldest scan mentions survive').toEqual(scans.slice(0, -3));
    });

    it('admits a waiting task source when a removal frees a visible row', () => {
      const scans = Array.from({ length: REFS_PER_SESSION }, (_, n) => ({ ...base, refKey: 's/r#' + n }));
      store.upsert('s', scans);
      store.upsert('s', [base], 'task-start');
      store.remove('s', scans[0]!.refKey, scans[0]!.relation);
      expect(store.find({ ref })).toEqual(['s']);
    });

    it('reports the hard ceiling and accepts edits to existing rows there', () => {
      const labels = Array.from({ length: REFS_PER_SESSION * 2 }, (_, n) => ({ ...base, addedBy: 'agent' as const, refKey: 's/r#' + n }));
      store.upsert('s', labels);
      expect(store.set('s', base), 'new hand edit exceeds the ceiling').toEqual({ status: 'capacity' });
      store.set('s', labels[0]!);
      store.upsert('s', [{ ...labels[0]!, addedBy: 'pr_link' }]);
      expect(store.labelsOf('s')[0]?.addedBy, 'a later link preserves the hand edit').toBe('user');
    });

    it('reactivates a suppressed hand edit at the total ceiling', () => {
      const rows = Array.from({ length: 2 * REFS_PER_SESSION }, (_, n) => ({
        ...base, refKey: 's/r#' + n, addedBy: 'agent' as const, suppressed: n === 0,
      }));
      store.upsert('s', rows);
      expect(store.set('s', { ...rows[0]!, suppressed: false })).toEqual({ status: 'ok' });
      expect(store.labelsOf('s')).toHaveLength(rows.length);
      expect(store.find({ ref: rows[0]!.refKey })).toEqual(['s']);
    });

    it('keeps the scan cursor until the session is deleted', () => {
      const offset = { path: '/test/one', offset: 44, mtimeMs: 16 };
      expect(store.hasScanned('s')).toBe(false);
      for (const id of ['s', 'other']) { store.upsert(id, [base]); store.setOffset(id, offset); }
      expect(store.hasScanned('s')).toBe(true);
      expect(store.offsetOf('s')).toEqual(offset);
      store.deleteSession('s');
      expect(store.offsetOf('s')).toBeUndefined();
      expect(store.find({ ref })).toEqual(['other']);
    });

    it('forgets reference evidence with its session and keeps another session intact', () => {
      const taskLabel = { ...base, relation: 'created' as const };
      for (const id of ['removed', 'kept']) store.upsert(id, [taskLabel], 'task-start');
      const kept = store.evidenceOf('kept');
      expect(kept?.taskLabels).toEqual([taskLabel]);
      store.deleteSession('removed');
      expect(store.evidenceOf('removed')).toBeUndefined();
      expect(store.evidenceOf('kept')).toEqual(kept);
      store.upsert('removed', [base]);
      expect(store.labelsOf('removed')).toEqual([base]);
    });

    it('rejects Jira review rows atomically', () => {
      expect(() => store.upsert('s', [base, { ...base, refKind: 'jira', refKey: 'TEST-' + 9, relation: 'review' }])).toThrow();
      expect(store.labelsOf('s')).toEqual([]);
    });
  });
}
