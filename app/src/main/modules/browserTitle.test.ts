import { expect, it, onTestFinished } from 'vitest';
import type { TabEvent } from '../../core/browser/runtime';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { LaunchContributors } from '../../core/session/index';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/index';
import type { BrowserViews } from '../browser/views';
import * as browserModule from './browser';

/** The browser module over the stored tree; the views only pass on the events of the test. */
async function openedTab() {
  const db = openStore(':memory:'), tree = new SqliteTreeService(db);
  let fire: (event: TabEvent) => void = () => undefined;
  const views = new Proxy({} as BrowserViews, { get: (_target, name) => (name === 'onEvent' ? (listener: typeof fire) => { fire = listener; return () => undefined; } : () => undefined) });
  const handle = browserModule.init({ events: createAppEventBus(), commands: new CommandRegistry(), db, dataDir: '/made-up-data', browserViews: views }, {
    tree, folderOf: () => undefined,
    sessions: { get: () => undefined, subscribe: () => () => undefined } as never,
    mcp: {} as never,
    profile: { settings: () => ({ isolation: { provider: 'srt' } }) } as never,
    permissions: { settings: () => ({ network: { allow: [] } }) } as never,
    inbox: { subscribe: () => () => undefined, resolveByDedupeKey: () => undefined } as never,
    launch: new LaunchContributors(),
    registry: {} as never,
  });
  onTestFinished(async () => { await handle.dispose?.(); db.close(); });
  const folder = tree.createFolder({ title: 'Work', titleSource: 'user' });
  const { leafId } = await handle.service.openTab({ folderId: folder.id, url: 'https://example.com/', createdBy: 'user' });
  return { tree, leafId, title: (title: string) => { fire({ type: 'title', leafId, title }); return tree.get(leafId)?.title; } };
}

it.each([
  ['a space', `${'x'.repeat(4095)} y`, 'x'.repeat(4095)],
  ['half of a character pair', `${'x'.repeat(4095)}\u{1F600}`, `${'x'.repeat(4095)}\uFFFD`],
])('follows the next page title when the cut of a long one leaves %s at its end', async (_end, long, stored) => {
  const tab = await openedTab();
  expect(tab.title(long), 'the title that the tree stores').toBe(stored);
  expect(tab.title('Later page'), 'the leaf still has the title of the app').toBe('Later page');
  tab.tree.rename(tab.leafId, 'Mine', 'user');
  expect(tab.title('Another page'), 'the title of the user stays').toBe('Mine');
});

it('follows a stored app title using the catalog value before the title event', async () => {
  const tab = await openedTab();
  tab.tree.rename(tab.leafId, 'example.com', 'app');
  expect(tab.title('Next page'), 'legacy app title follows the saved catalog title').toBe('Next page');
  expect(tab.tree.get(tab.leafId)?.titleSource, 'page title has external source').toBe('external');
  tab.tree.rename(tab.leafId, 'Next page', 'user');
  expect(tab.title('Later page'), 'explicit user confirmation stays even with equal text').toBe('Next page');
});
