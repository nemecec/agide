import { expect, it } from 'vitest';
import { offersUndo, type AuditEntry } from './types';
it('offers undo only for a known completed or interrupted operation with no prior undo', () => {
  const after = { parentId: null, index: 0, title: 'Folder', titleSource: 'assistant' as const };
  const base: Pick<AuditEntry, 'outcome' | 'undo'> = { outcome: 'ok', undo: { op: 'create_folder', nodeId: 'node', after } };
  expect(offersUndo(base), 'completed operation').toBe(true);
  expect(offersUndo({ ...base, outcome: 'failed', code: 'interrupted' }), 'interrupted known operation').toBe(true);
  for (const entry of [{ outcome: 'ok' as const }, { ...base, undo: { op: 'create_folder' as const, after }, outcome: 'failed' as const, code: 'interrupted' }, ...(['pending', 'refused', 'failed'] as const).map(outcome => ({ ...base, outcome })), { ...base, undoneAt: 'done' }, { ...base, undoClaimedAt: 'claimed' }]) expect(offersUndo(entry), 'ineligible row has no undo').toBe(false);
});
