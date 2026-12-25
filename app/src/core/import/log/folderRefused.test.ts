import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openImportLog } from './index';
import { importRowSchema } from '../schemas';

it('reads stored failures from an earlier build alongside refused directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'import-errors-'));
  try {
    const log = openImportLog(root);
    try {
      for (const error of ['folder_gone', 'folder_refused', 'folder_in_app_data'] as const) {
        const [id] = log.enqueue([{ sourceSessionId: error, sourceFolder: '/source', sourceCwd: '/work', sourceTitle: 'Session', mode: 'fork', newSessionId: 'child', targetProfile: 'target' }]);
        log.claim('target');
        log.finish(id!, { state: 'failed', error });
      }
    } finally { log.close(); }
    const reopened = openImportLog(root);
    try {
      const rows = reopened.list('target', undefined).rows.map(row => importRowSchema.parse(row));
      expect(rows.map(row => row.error).sort()).toEqual(['folder_gone', 'folder_in_app_data', 'folder_refused']);
    } finally { reopened.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
