import { expect, it, vi } from 'vitest';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { requestHash } from '../../inbox/itemText';
import { InMemoryTreeService } from '../../tree/InMemoryTreeService';
import { approvalPort } from './approvalPort';
import type { TerminalDialogReminders } from './terminalDialogReminder';

it.each(['origin', 'session', 'kind'] as const)('refuses an item with the correct request key but another %s', (field) => {
  const tree = new InMemoryTreeService();
  const inbox = new InMemoryInboxService(tree);
  const folderId = tree.createFolder({ titleSource: 'user', title: 'Project' }).id;
  const input = { path: 'report.txt' };
  inbox.post({ folderId, kind: field === 'kind' ? 'input' : 'approval', source: 'app', origin: field === 'origin' ? 'mcp:inbox_ask' : 'hook:PermissionRequest', sessionId: field === 'session' ? 'other' : 'session', message: 'A request', textAuthor: 'app', dedupeKey: `perm:session:${requestHash('Read', input)}` });
  const port = approvalPort({ inbox, sessions: { get: () => undefined }, reminders: { post: vi.fn() } as unknown as TerminalDialogReminders });
  expect(port.itemFor('session', 'Read', input)).toBeUndefined();
});
