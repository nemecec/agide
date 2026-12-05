import { describe, expect, it } from 'vitest';
import type { ServiceId } from '../../../core/browser/types';
import { CREATE_TAB_PER_MINUTE, TabBridge, type BridgeCaller, type BridgeDeps, type BridgeLibrary, type TabContents } from './tabBridge';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

let nextId = 100;
function contents(): TabContents & { destroyed: boolean } {
  const tab = { id: nextId++, destroyed: false, isDestroyed: () => tab.destroyed };
  return tab;
}

/** A library that keeps its tab set the way the library's store does and calls the host back on removal. */
function fakeLibrary(bridge: () => TabBridge, service: ServiceId) {
  const tabs = new Set<TabContents>();
  const log: string[] = [];
  const library: BridgeLibrary = {
    addTab: (tab, window) => {
      log.push(`add ${tab.id} ${(window as { name: string }).name}`);
      tabs.add(tab);
    },
    removeTab: (tab) => {
      log.push(`remove ${tab.id}`);
      if (!tabs.delete(tab)) return;
      bridge().impl(service).removeTab(tab, {});
    },
    selectTab: (tab) => void log.push(`select ${tab.id}`),
  };
  /** `chrome.tabs.remove` of an extension: the library forgets the tab, then calls the host back. */
  const extensionRemoves = (tab: TabContents) => {
    tabs.delete(tab);
    bridge().impl(service).removeTab(tab, {});
  };
  return { library, tabs, log, extensionRemoves };
}

function setup(overrides: Partial<BridgeDeps> = {}) {
  let caller: BridgeCaller | undefined;
  let now = 0;
  const leaves = new Map<string, TabContents>();
  const opened: { folderId: string; url: string }[] = [];
  const revealed: string[] = [];
  const removed: string[] = [];
  const windows: string[] = [];
  const folders = new Map<string, string>([['leaf-1', 'folder-1']]);
  let bridge!: TabBridge;
  const deps: BridgeDeps = {
    window: () => ({ name: 'main' }),
    caller: () => caller,
    hostsOf: (id) => (id === ID ? ['allowed.example', '*.vault.example'] : []),
    userAddress: (url) => (/^https?:\/\//.test(url) ? new URL(url).href : undefined),
    serviceForUrl: (url) => (new URL(url).hostname.endsWith('slack.com') ? 'slack' : 'web'),
    folderOf: (leafId) => folders.get(leafId),
    openTab: async (input) => {
      opened.push(input);
      const leafId = `leaf-${opened.length + 1}`;
      folders.set(leafId, input.folderId);
      const tab = contents();
      leaves.set(leafId, tab);
      if (deps.serviceForUrl(input.url) === 'web') bridge.tabCreated('web', leafId, tab);
      return { leafId };
    },
    openExtensionWindow: async (_service, extensionId, url) => {
      windows.push(`${extensionId.slice(0, 1)} ${url}`);
      return { contents: contents(), window: { name: 'extension window' } };
    },
    revealLeaf: (leafId) => void revealed.push(leafId),
    removeLeaf: (leafId) => void removed.push(leafId),
    now: () => now,
    ...overrides,
  };
  bridge = new TabBridge(deps);
  const web = fakeLibrary(() => bridge, 'web');
  return {
    bridge,
    web,
    opened,
    revealed,
    removed,
    windows,
    leaves,
    as: (id: string | undefined, service: ServiceId = 'web') => {
      caller = id === undefined ? undefined : { extensionId: id, service };
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('registering tabs', () => {
  it('registers each tab with the main window once the library is on the session, also a tab that came before', () => {
    const { bridge, web } = setup();
    const early = contents();
    bridge.tabCreated('web', 'leaf-1', early);
    expect(web.log, 'nothing to register with yet').toEqual([]);
    bridge.attach('web', web.library);
    const late = contents();
    bridge.tabCreated('web', 'leaf-2', late);
    expect(web.log, 'both tabs, with the main window').toEqual([`add ${early.id} main`, `add ${late.id} main`]);
  });

  it('keeps the tabs of other services away from a session\'s library', () => {
    const { bridge, web } = setup();
    bridge.attach('web', web.library);
    bridge.tabCreated('slack', 'leaf-9', contents());
    expect(web.log, 'a slack tab is not registered in web').toEqual([]);
  });

  it('registers only the session\'s own tabs when the library comes, so a tab of another service never reaches it', () => {
    const { bridge, web } = setup();
    const slack = contents();
    bridge.tabCreated('slack', 'leaf-9', slack);
    const own = contents();
    bridge.tabCreated('web', 'leaf-1', own);
    bridge.attach('web', web.library);
    expect(web.log, 'only the web tab').toEqual([`add ${own.id} main`]);
  });

  it('keeps registering the other tabs when the library refuses one', () => {
    const { bridge, web } = setup();
    const refused = contents();
    const kept = contents();
    bridge.tabCreated('web', 'leaf-1', refused);
    bridge.tabCreated('web', 'leaf-2', kept);
    const added: number[] = [];
    const error = console.error;
    console.error = () => undefined;
    try {
      const library: BridgeLibrary = {
        ...web.library,
        addTab: (tab) => {
          if (tab === refused) throw new TypeError('Invalid WebContents argument');
          added.push(tab.id);
        },
      };
      expect(() => bridge.attach('web', library), 'one refused tab does not stop the attach').not.toThrow();
    } finally {
      console.error = error;
    }
    expect(added, 'the other tab').toEqual([kept.id]);
  });

  it('tells which extension opened a tab\'s leaf', async () => {
    const { bridge, web, leaves, as } = setup();
    bridge.attach('web', web.library);
    const user = contents();
    bridge.tabCreated('web', 'leaf-1', user);
    as(ID);
    await bridge.impl('web').createTab({ url: 'https://allowed.example/' });
    expect(bridge.creatorOf(leaves.get('leaf-2')!), 'the extension\'s leaf').toBe(ID);
    expect(bridge.creatorOf(user), 'the user\'s leaf').toBeUndefined();
    expect(bridge.creatorOf(contents()), 'an unknown tab').toBeUndefined();
  });

  it('registers a tab with the window the deps give when there is no main window', () => {
    const { bridge, web } = setup({ window: () => ({ name: 'parking' }) });
    bridge.attach('web', web.library);
    const tab = contents();
    bridge.tabCreated('web', 'leaf-1', tab);
    expect(web.log, 'the fallback window').toEqual([`add ${tab.id} parking`]);
  });

  it('selects a focused tab in the library and removes a destroyed one without closing a leaf', () => {
    const { bridge, web, removed } = setup();
    bridge.attach('web', web.library);
    const tab = contents();
    bridge.tabCreated('web', 'leaf-1', tab);
    bridge.tabFocused(tab);
    bridge.tabDestroyed(tab);
    expect(web.log.slice(1), 'select, then remove').toEqual([`select ${tab.id}`, `remove ${tab.id}`]);
    expect(removed, 'the removal callback during Agide\'s own removal does nothing').toEqual([]);
    bridge.tabFocused(tab);
    expect(web.log.at(-1), 'a forgotten tab is not selected').toBe(`remove ${tab.id}`);
  });

  it('selects a tab by its contents id for an activation', () => {
    const { bridge, web } = setup();
    bridge.attach('web', web.library);
    const tab = contents();
    bridge.tabCreated('web', 'leaf-1', tab);
    bridge.selectById(tab.id);
    bridge.selectById(99_999);
    expect(web.log.at(-1), 'the named tab').toBe(`select ${tab.id}`);
  });
});

describe('createTab', () => {
  it('opens an allowed address in the folder of the session\'s active tab and returns its contents with the main window', async () => {
    const { bridge, web, opened, leaves, as } = setup();
    bridge.attach('web', web.library);
    bridge.tabCreated('web', 'leaf-1', contents());
    as(ID);
    const [tab, window] = await bridge.impl('web').createTab({ url: 'https://allowed.example/vault' });
    expect(opened, 'one leaf in the active tab\'s folder').toEqual([{ folderId: 'folder-1', url: 'https://allowed.example/vault' }]);
    expect(tab, 'the contents of the new leaf').toBe(leaves.get('leaf-2'));
    expect(window, 'the main window').toEqual({ name: 'main' });
  });

  it('refuses a host outside the extension\'s lists, an address the user may not open, a call without an extension, and a caller of another session', async () => {
    const { bridge, web, opened, as } = setup();
    bridge.attach('web', web.library);
    bridge.tabCreated('web', 'leaf-1', contents());
    as(ID);
    await expect(bridge.impl('web').createTab({ url: 'https://evil.example/' }), 'a host outside the lists').rejects.toThrow(/not on the extension's list/);
    await expect(bridge.impl('web').createTab({ url: 'https://vault.example/' }), 'the host of a star pattern itself').rejects.toThrow(/not on the extension's list/);
    await expect(bridge.impl('web').createTab({ url: 'file:///etc/hosts' }), 'a file address').rejects.toThrow(/cannot open/);
    await expect(bridge.impl('web').createTab({}), 'no address').rejects.toThrow(/cannot open/);
    as(OTHER);
    await expect(bridge.impl('web').createTab({ url: 'https://allowed.example/' }), 'another extension without that host').rejects.toThrow(/not on the extension's list/);
    as(undefined);
    await expect(bridge.impl('web').createTab({ url: 'https://allowed.example/' }), 'no calling extension').rejects.toThrow(/no extension/);
    as(ID, 'slack');
    await expect(bridge.impl('web').createTab({ url: 'https://allowed.example/' }), 'a caller of another session').rejects.toThrow(/no extension/);
    expect(opened, 'nothing opened').toEqual([]);
  });

  it('opens a subdomain of a star pattern', async () => {
    const { bridge, web, opened, as } = setup();
    bridge.attach('web', web.library);
    bridge.tabCreated('web', 'leaf-1', contents());
    as(ID);
    await bridge.impl('web').createTab({ url: 'https://app.vault.example/' });
    expect(opened.map((entry) => entry.url), 'opened').toEqual(['https://app.vault.example/']);
  });

  it('refuses when the session has no tab whose folder could take the new leaf', async () => {
    const { bridge, web, as } = setup();
    bridge.attach('web', web.library);
    as(ID);
    await expect(bridge.impl('web').createTab({ url: 'https://allowed.example/' }), 'no tab in the session').rejects.toThrow(/no folder/);
  });

  it('opens an address of another service as a tab of that service and fails the call', async () => {
    const { bridge, web, opened, as } = setup({ hostsOf: () => ['*.slack.com'] });
    bridge.attach('web', web.library);
    bridge.tabCreated('web', 'leaf-1', contents());
    as(ID);
    await expect(bridge.impl('web').createTab({ url: 'https://team.slack.com/' }), 'another service').rejects.toThrow(/another service/);
    expect(opened, 'the tab of the other service was opened').toEqual([{ folderId: 'folder-1', url: 'https://team.slack.com/' }]);
  });

  it('allows at most six tabs a minute per extension', async () => {
    const { bridge, web, opened, as, advance } = setup();
    bridge.attach('web', web.library);
    bridge.tabCreated('web', 'leaf-1', contents());
    as(ID);
    for (let i = 0; i < CREATE_TAB_PER_MINUTE; i += 1) await bridge.impl('web').createTab({ url: `https://allowed.example/${i}` });
    await expect(bridge.impl('web').createTab({ url: 'https://allowed.example/7' }), 'the seventh within the minute').rejects.toThrow(/too many/);
    advance(59_999);
    await expect(bridge.impl('web').createTab({ url: 'https://allowed.example/8' }), 'still within the minute').rejects.toThrow(/too many/);
    advance(1);
    await bridge.impl('web').createTab({ url: 'https://allowed.example/9' });
    expect(opened, 'six, then one more after the minute').toHaveLength(CREATE_TAB_PER_MINUTE + 1);
    expect(CREATE_TAB_PER_MINUTE, 'the limit of the record').toBe(6);
  });

  it('opens the extension\'s own page in an extension window and refuses another extension\'s page', async () => {
    const { bridge, web, windows, opened, as } = setup();
    bridge.attach('web', web.library);
    as(ID);
    const [tab, window] = await bridge.impl('web').createTab({ url: `chrome-extension://${ID}/popup.html?uilocation=popout` });
    expect(windows, 'an extension window').toEqual([`a chrome-extension://${ID}/popup.html?uilocation=popout`]);
    expect(window, 'the extension window').toEqual({ name: 'extension window' });
    expect(typeof tab.id, 'its contents').toBe('number');
    await expect(bridge.impl('web').createTab({ url: `chrome-extension://${OTHER}/popup.html` }), 'another extension\'s page').rejects.toThrow(/cannot open/);
    expect(opened, 'no leaf').toEqual([]);
  });
});

describe('the library\'s callbacks', () => {
  it('reveals a tab that an extension activates, and only then', () => {
    const { bridge, web, revealed, as } = setup();
    bridge.attach('web', web.library);
    const tab = contents();
    bridge.tabCreated('web', 'leaf-1', tab);
    bridge.impl('web').selectTab(tab, {});
    expect(revealed, 'Agide\'s own registration reveals nothing').toEqual([]);
    as(ID);
    bridge.impl('web').selectTab(tab, {});
    bridge.impl('web').selectTab(contents(), {});
    expect(revealed, 'the extension\'s activation reveals the leaf; an unknown tab nothing').toEqual(['leaf-1']);
  });

  it('closes a leaf that the extension created in this run when it removes it', async () => {
    const { bridge, web, removed, leaves, as } = setup();
    bridge.attach('web', web.library);
    bridge.tabCreated('web', 'leaf-1', contents());
    as(ID);
    await bridge.impl('web').createTab({ url: 'https://allowed.example/' });
    web.extensionRemoves(leaves.get('leaf-2')!);
    expect(removed, 'the extension\'s own leaf').toEqual(['leaf-2']);
  });

  it('keeps a leaf that the extension did not create and registers it again', async () => {
    const { bridge, web, removed, as } = setup();
    bridge.attach('web', web.library);
    const tab = contents();
    bridge.tabCreated('web', 'leaf-1', tab);
    as(ID);
    web.extensionRemoves(tab);
    expect(removed, 'the user\'s leaf stays').toEqual([]);
    await Promise.resolve();
    expect(web.tabs.has(tab), 'the tab is registered again').toBe(true);
  });

  it('does not close a leaf that another extension created, and does not register a destroyed tab again', async () => {
    const { bridge, web, removed, leaves, as } = setup({ hostsOf: () => ['allowed.example'] });
    bridge.attach('web', web.library);
    bridge.tabCreated('web', 'leaf-1', contents());
    as(OTHER);
    await bridge.impl('web').createTab({ url: 'https://allowed.example/' });
    as(ID);
    const created = leaves.get('leaf-2') as TabContents & { destroyed: boolean };
    web.extensionRemoves(created);
    expect(removed, 'another extension\'s leaf stays').toEqual([]);
    created.destroyed = true;
    web.tabs.delete(created);
    web.extensionRemoves(created);
    await Promise.resolve();
    expect(web.tabs.has(created), 'a destroyed tab stays out').toBe(false);
  });

  it('answers false to every permission request', async () => {
    const { bridge } = setup();
    await expect(bridge.impl('web').requestPermissions(), 'the request').resolves.toBe(false);
  });
});
