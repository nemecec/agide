import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkParity } from '../../core/commands/parity';
import { toolsFrom } from '../../core/mcp/tools';
import { startAppModules, type AppModules } from '../appForTests';
import { codeOf, ui } from './notesTestKit';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * What the editor record (0047) looks like in the real module graph and no builder's work changes: the files module after mounts,
 * the parity rows of the user's file and thread commands, no tool for them, `review_thread` wired to the manager, the send-back
 * preview, and `report_outcome` with its replies. i-editor owns this file. The handlers of the file commands are tested in
 * `files.test.ts` (w-files) and the handler of `review_file_text` in `reviewThreads.test.ts` (w-threads).
 */

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'editor-graph-'));
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(dir);
  }
});

const start = async (): Promise<AppModules> => {
  app = await startAppModules({ dataDir: dir });
  return app;
};

describe('the editor record in the real module graph', () => {
  it('provides the files service after mounts', async () => {
    const running = await start();
    expect(Object.keys(running.services).slice(-7), 'mounts, then files, then setup, then assistant').toEqual(['mounts', 'files', 'setup', 'assistant', 'proposals', 'readers', 'janitor']);
    expect(running.services.files.userEdits('sw1', 'worker'), 'no user edits yet').toEqual([]);
  });

  it('lists the file commands, review_thread and review_file_text in the parity table as UI commands with a reason, and no review_comment', async () => {
    const running = await start();
    const report = checkParity(running.commands.list(), toolsFrom(running.commands, 'app', 'default').map((tool) => tool.name));
    const rows = new Map(report.rows.map((row) => [row.id, row]));
    const ids = ['file_list_dir', 'file_read', 'file_write', 'file_watch', 'file_unwatch', 'file_user_edits', 'review_thread', 'review_file_text'];
    for (const id of ids) expect(rows.get(id), `${id} is bound to the UI, no tool, and states why`).toMatchObject({ ui: 'bound', mcp: false, exposed: false, exempt: expect.any(String) });
    expect(rows.has('review_comment'), 'review_comment is gone').toBe(false);
    expect(report.missing.filter((id) => ids.includes(id)), 'none of them is a parity gap').toEqual([]);
  });

  it('offers no file command, review_file_text or review_thread as a tool', async () => {
    const running = await start();
    const names = toolsFrom(running.commands, 'app', 'default').map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('file_') || name === 'review_file_text' || name === 'review_thread'), 'the user\'s file and thread commands are no tools').toEqual([]);
  });

  it('wires review_thread and the send-back preview to the manager, so an unknown changeset is not found and an agent cannot call them', async () => {
    const running = await start();
    const unknown = 'cs_0123456789abcdef';
    expect(await codeOf(running, 'review_thread', { action: 'create', changesetId: unknown, anchor: { level: 'changeset' }, body: 'x' }, ui), 'create on an unknown changeset').toBe('not_found');
    expect(await codeOf(running, 'review_thread', { action: 'resolve', threadId: 'th_0123456789ab' }, ui), 'resolve an unknown thread').toBe('not_found');
    expect(await codeOf(running, 'review_send_back', { changesetId: unknown, expectedHash: 'a'.repeat(64), preview: true }, ui), 'a preview of an unknown changeset').toBe('not_found');
    expect(await codeOf(running, 'review_thread', { action: 'resolve', threadId: 'th_0123456789ab' }, { kind: 'mcp', sessionId: 's', folderId: 'f' }), 'a session').toBe('not_found');
  });

  it('lists report_outcome for a worker with the replies field and its bounds', async () => {
    const running = await start();
    const tool = toolsFrom(running.commands, 'app', 'worker').find((candidate) => candidate.name === 'report_outcome');
    const properties = (tool?.inputSchema as { properties?: Record<string, { maxItems?: number }> } | undefined)?.properties;
    expect(Object.keys(properties ?? {}), 'the replies field is part of the tool').toContain('replies');
    expect(properties?.['replies']?.maxItems, 'at most fifty replies in one call').toBe(50);
    expect(toolsFrom(running.commands, 'app', 'default').some((candidate) => candidate.name === 'report_outcome'), 'a default session has no report_outcome').toBe(false);
  });
});
