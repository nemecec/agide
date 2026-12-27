import { beforeEach, expect, it } from 'vitest';
import type { SessionInfo, SessionService } from '../session/types';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import type { TitleSource } from '../tree/types';
import { ItemContext } from './ItemContext';
import { SqliteInboxService } from './SqliteInboxService';

const NAME = 'in\u202Evo\u200Bice\u3164';
const SHOWN = 'in\\u{202E}vo\\u{200B}ice\\u{3164}';

let tree: SqliteTreeService;
let inbox: SqliteInboxService;
let context: ItemContext;
let session: SessionInfo;
beforeEach(() => {
  const db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  inbox = new SqliteInboxService(db, tree);
  context = new ItemContext(db, tree, { get: () => session } as Pick<SessionService, 'get'>);
});

const names = (folderTitle: string, folderSource: TitleSource, leafTitle: string, leafSource: TitleSource) => {
  const folder = tree.createFolder({ title: folderTitle, titleSource: folderSource });
  const leaf = tree.createLeaf({ title: leafTitle, titleSource: leafSource, parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
  session = { id: 's1', title: NAME, status: 'idle' } as SessionInfo;
  const { item } = inbox.post({ folderId: folder.id, kind: 'status', source: 'app', origin: 'test', sessionId: 's1', message: 'm', textAuthor: 'app' });
  const { project, session: shown } = context.forItem(item);
  const result = [project?.name, context.projectName(item), shown?.name];
  tree.remove(leaf.id);
  return result;
};

it('shows hidden characters of names that the user did not type as escapes, on the card and in the title of the notification', () => {
  for (const source of ['external', 'unknown'] as const) expect(names(NAME, source, NAME, source), source).toEqual([SHOWN, SHOWN, SHOWN]);
  expect(names('❤\uFE0F \u2800', 'external', NAME, 'external')[0], 'the rule of plainText').toBe('❤\uFE0F \\u{2800}');
});

it('shows names of the user and of the app as they are', () => {
  for (const source of ['user', 'app'] as const) expect(names(NAME, source, NAME, source), source).toEqual([NAME, NAME, NAME]);
});

it('takes the source of a leaf for its session only while both have the same title', () => {
  expect(names('F', 'user', 'invoice', 'user'), 'the user renamed the leaf').toEqual(['F', 'F', SHOWN]);
});

it('shows the escapes of a session without a leaf', () => {
  session = { id: 's2', title: NAME, status: 'idle' } as SessionInfo;
  const { item } = inbox.post({ folderId: null, kind: 'status', source: 'app', origin: 'test', sessionId: 's2', message: 'm', textAuthor: 'app' });
  expect(context.forItem(item).session?.name, 'no source is known').toBe(SHOWN);
});
