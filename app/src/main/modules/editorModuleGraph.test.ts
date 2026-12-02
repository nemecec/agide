import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toolsFrom } from '../../core/mcp/tools';
import { startAppModules, type AppModules } from '../appForTests';
import { codeOf, ui } from './notesTestKit';

/**
 * What the editor record (0047) looks like in the real module graph and no builder's work changes: the files module after mounts,
 * no tool for the user's file and thread commands, `review_thread` wired to the manager, the send-back preview, and `report_outcome`
 * with its replies. i-editor owns this file. The `not_built` answers of the file commands and of `review_file_text` are in
 * `files.test.ts` (w-files) and `reviewThreads.test.ts` (w-threads), which replace them when they fill the handlers.
 */

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'editor-graph-'));
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const start = async (): Promise<AppModules> => {
  app = await startAppModules({ dataDir: dir });
  return app;
};

describe('the editor record in the real module graph', () => {
  it('provides the files service after mounts', async () => {
    const running = await start();
    expect(Object.keys(running.services).slice(-2), 'mounts, then files').toEqual(['mounts', 'files']);
    expect(running.services.files.userEdits('sw1', 'worker'), 'no user edits yet').toEqual([]);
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
