import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openStore } from '../store/Store';
import type { Label } from '../import/types';
import { SqliteSessionRefsStore } from './SqliteSessionRefsStore';
import { scanTranscriptForRefs } from './scanTranscriptForRefs';

const label: Label = { refKind: 'pr', refKey: 'group/repo#1', relation: 'mentioned', addedBy: 'scan', inUserMessage: false, suppressed: false, firstSeenAt: '2026-12-01' };
const evidence = { sawPrompt: false, sawPrCreate: false, links: [], jiraTools: [] };

describe('damaged reference scans', () => {
  it.each(['{ private content', 'null', '{}', '{"sawPrompt":false,"sawPrCreate":false,"links":[],"jiraTools":[1]}', '{"sawPrompt":0,"sawPrCreate":false,"links":[],"jiraTools":[]}', '{"sawPrompt":false,"sawPrCreate":false,"links":[["group/repo#1"]],"jiraTools":[]}', '{"sawPrompt":false,"sawPrCreate":false,"links":[],"jiraTools":[],"taskLabels":[{"refKey":"group/repo#1"}]}', '{"sawPrompt":false,"sawPrCreate":false,"links":[],"jiraTools":[],"independentMentions":null}', '{"sawPrompt":false,"sawPrCreate":false,"links":[],"jiraTools":[["tool","other"]]}'])('makes unreadable evidence again from the transcript and keeps the labels: %s', async (damage) => {
    const db = openStore(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new SqliteSessionRefsStore(db);
      const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'refs-'))), 'transcript.jsonl');
      writeFileSync(path, ['group/repo#2', 'group/repo#3'].map((content) => JSON.stringify({ type: 'user', message: { content } }) + '\n').join(''));
      const scan = (sessionId: string) => scanTranscriptForRefs({ sessionId, path, store, yield: async () => {} });
      for (const id of ['bad', 'good']) {
        await scan(id);
        store.set(id, { ...label, addedBy: 'user' });
        store.remove(id, 'group/repo#2', 'mentioned');
      }
      const healthy = { labels: store.labelsOf('good'), offset: store.offsetOf('good') };
      db.prepare('UPDATE session_ref_evidence SET evidence = ? WHERE session_id = ?').run(damage, 'bad');
      expect(store.offsetOf('bad')).toBeUndefined();
      expect(store.evidenceOf('bad')).toBeUndefined();
      expect(store.hasScanned('bad')).toBe(false);
      expect(store.set('bad', { ...label, refKey: 'group/repo#4', addedBy: 'user' }), 'the user can add a label').toEqual({ status: 'ok' });
      store.remove('bad', 'group/repo#4', 'mentioned');
      expect(await scan('bad')).toEqual({ status: 'ok' });
      expect(store.labelsOf('bad').filter((row) => row.refKey !== 'group/repo#4'), 'the hidden label stays hidden, and the label of the user stays').toEqual(healthy.labels);
      expect(store.offsetOf('bad')).toEqual(healthy.offset);
      expect(warn.mock.calls).toEqual([['Ignoring invalid session reference data', 'bad']]);
    } finally { warn.mockRestore(); db.close(); }
  });
  it('reads the transcript from its start when a task label is added to unreadable evidence', () => {
    const db = openStore(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new SqliteSessionRefsStore(db);
      store.setOffset('s', { path: '/transcript', offset: 100, mtimeMs: 1, evidence });
      db.prepare('UPDATE session_ref_evidence SET evidence = ?').run('{ private content');
      store.upsert('s', [label], 'task-start');
      expect(store.offsetOf('s'), 'no checkpoint goes with evidence that knows only the task').toBeUndefined();
      expect(store.evidenceOf('s')?.taskLabels).toEqual([label]);
    } finally { warn.mockRestore(); db.close(); }
  });
  it('forgets a closed session with unreadable evidence', () => {
    const db = openStore(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new SqliteSessionRefsStore(db);
      store.commitScan('s', { removed: [], updated: [label] }, { path: '/transcript', offset: 100, mtimeMs: 1, evidence });
      db.prepare('UPDATE session_ref_evidence SET evidence = ?').run('{ private content');
      store.deleteSession('s');
      for (const table of ['session_refs', 'session_ref_scan', 'session_ref_evidence']) expect(db.prepare(`SELECT * FROM ${table}`).all(), table).toEqual([]);
    } finally { warn.mockRestore(); db.close(); }
  });
  it('accepts earlier evidence without optional fields and current task labels and command markers', () => {
    const db = openStore(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new SqliteSessionRefsStore(db);
      for (const value of [evidence, { ...evidence, links: [['group/repo#1', '2026-12-01']], jiraTools: [['tool', 'command']], taskLabels: [label], independentMentions: [label], undatedAt: '2026-12-01' }]) {
        store.setOffset('s', { path: '/transcript', offset: 1, mtimeMs: 2, evidence: value as never });
        expect(store.evidenceOf('s')).toEqual(value);
      }
      db.prepare('UPDATE session_ref_scan SET offset = ? WHERE session_id = ?').run('damaged', 's');
      expect(store.offsetOf('s')).toBeUndefined();
      store.setOffset('s', { path: '/transcript', offset: 0, mtimeMs: 1 });
      expect(store.offsetOf('s')).toEqual({ path: '/transcript', offset: 0, mtimeMs: 1 });
    } finally { warn.mockRestore(); db.close(); }
  });
});
