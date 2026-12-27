import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FIRST_PARTY_MANIFEST, InMemoryBlockRegistry, PRESETS } from '../blocks/index';
import { LAYOUT_MAX_NESTING, type LayoutDocument } from '../blocks/layout';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller } from '../commands/types';
import { ContextStore } from '../context/index';
import { removeTrees } from '../fixtures/tempTrees';
import { callTool } from '../mcp/tools';
import { InMemoryTreeService } from '../tree/index';
import { WITHHELD } from './agentView';
import { MAIN_WINDOW, registerLayoutCommands, type WindowCapturer } from './commands';
import { InMemoryLayoutHistory } from './LayoutHistory';
import { LayoutFiles } from './LayoutFiles';
import { LayoutManager } from './LayoutManager';

/** Stands in every id, title and path of the other folder. */
const MARKER = 'billing';
const ui: Caller = { kind: 'ui' };

interface Reply {
  readonly isError: boolean;
  readonly text: string;
}

describe('the layout as an agent of one folder reads and changes it', () => {
  let dir: string;
  let manager: LayoutManager;
  let commands: CommandRegistry;
  let context: ContextStore;
  let tree: InMemoryTreeService;
  let mine: string;
  let inside: string;
  let theirs: string;
  let capture: WindowCapturer;
  let agent: Caller;

  const user = async (id: string, input: unknown): Promise<void> => {
    const result = await commands.invoke(id, input, ui);
    if (!result.ok) throw new Error(`the user's ${id} failed: ${result.error.message}`);
  };
  /** A tool call as the agent gets it: the text of the result or the error. */
  const tool = async (id: string, input: unknown = {}): Promise<Reply> => {
    const result = await callTool(commands, id, input, agent);
    return { isError: result.isError === true, text: result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n') };
  };
  const value = (reply: Reply) => JSON.parse(reply.text) as { layout: LayoutDocument; revision: number; summary: string[]; diff: { changed: unknown[] }; lastChange?: object; ok: boolean };
  const stored = (): LayoutDocument => manager.get().layout;
  const revision = (): number => stored().revision;
  const apply = (patch: unknown[]): Promise<Reply> => tool('layout_apply', { expectedRevision: revision(), patch });
  const addPane = (id: string, instance: object) => [
    { op: 'add', path: `/instances/${id}`, value: { version: '^1', configVersion: 1, config: {}, ...instance } },
    { op: 'add', path: '/arrangement/children/-', value: { tabs: { panes: [id] } } },
  ];

  beforeEach(async () => {
    let next = 0;
    let prefix = 'own';
    dir = mkdtempSync(join(tmpdir(), 'agide-agent-layout-'));
    tree = new InMemoryTreeService(() => `${prefix}-${(next += 1)}`);
    mine = tree.createFolder({ titleSource: 'user', title: 'Mine' }).id;
    inside = tree.createFolder({ titleSource: 'user', title: 'Inside', parentId: mine }).id;
    prefix = MARKER;
    theirs = tree.createFolder({ titleSource: 'user', title: 'Billing' }).id;
    agent = { kind: 'mcp', sessionId: 's1', folderId: mine };
    tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: mine, surfaceType: 'claude-session', surfaceId: 's1' });
    const blocks = new InMemoryBlockRegistry();
    blocks.register(FIRST_PARTY_MANIFEST, 'first-party');
    context = new ContextStore(() => undefined);
    manager = new LayoutManager({ files: new LayoutFiles(join(dir, 'layouts'), join(dir, 'window.json')), presets: PRESETS, registry: blocks, history: new InMemoryLayoutHistory(), emit: () => undefined });
    manager.start();
    commands = new CommandRegistry();
    capture = () => Promise.reject(new Error('no window in this test'));
    registerLayoutCommands(commands, { manager, blocks, context, tree, capture: (request) => capture(request) });
    context.set(MAIN_WINDOW, 'node.current', mine);
  });
  afterEach(() => {
    try {
      manager.stop();
    } finally {
      removeTrees(dir);
    }
  });

  it('updates capture scope when the caller moves while the picture waits', async () => {
    capture = async ({ inScope, masked }) => {
      expect(inScope?.(mine)).toBe(true);
      tree.move(tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 's1')!.id, { parentId: theirs });
      expect(inScope?.(mine)).toBe(false);
      expect(inScope?.(theirs)).toBe(true);
      return { data: '', width: 1, height: 1, masked: masked() };
    };
    expect(await commands.invoke('ui_capture_window', {}, agent)).toMatchObject({ ok: true });
  });

  /** The user opens the inbox of the other folder and a file of its mount, and binds a surface host to one of its nodes. */
  async function userOpensForeignPanes(): Promise<void> {
    await user('layout_apply', {
      expectedRevision: revision(),
      patch: [
        ...addPane('inbox-1', { type: 'agide/inbox', config: { folderId: theirs, title: `Inbox: ${MARKER}` } }),
        ...addPane('file-1', { type: 'agide/file', config: { root: { kind: 'mount', mountId: `${MARKER}-mount` }, path: `${MARKER}/2026.md` } }),
        ...addPane('host-1', { type: 'agide/surface-host', config: { emptyText: 'Nothing open' }, bindings: { node: { value: theirs }, extra: { source: 'tree.node', params: { id: theirs } } } }),
        ...addPane('ghost-1', { type: 'acme/ghost', config: { limit: 3, wide: true, note: MARKER } }),
      ],
    });
  }

  it('reads the panes and their arrangement, with config and binding values of another folder withheld', async () => {
    await userOpensForeignPanes();
    const reply = await tool('layout_get');
    expect(reply.text, 'nothing names the other folder').not.toContain(MARKER);
    const { layout } = value(reply);
    expect(Object.keys(layout.instances), 'every pane is listed').toEqual(Object.keys(stored().instances));
    expect(layout.arrangement, 'the arrangement is complete').toEqual(stored().arrangement);
    expect(layout.instances['inbox-1'], 'the inbox keeps its type and its keys').toMatchObject({ type: 'agide/inbox', config: { folderId: WITHHELD, title: WITHHELD } });
    expect(layout.instances['ghost-1']?.config, 'numbers and switches are readable, a text is not').toEqual({ limit: 3, wide: true, note: WITHHELD });
    expect(layout.instances['host-1']?.bindings, 'the bindings to the other folder are withheld').toEqual({ node: { value: WITHHELD }, extra: { value: WITHHELD } });
    expect(layout.instances['host-1']?.config, 'the text of an empty surface host is withheld').toEqual({ emptyText: WITHHELD });
  });

  it('names a broken layout file without quoting its contents', async () => {
    const id = manager.get().layoutId;
    writeFileSync(join(dir, 'layouts', `${id}.json`), '{"billing": nope}');
    manager.reloadFromDisk(id);
    const reply = await tool('layout_get');
    expect(reply.text).not.toContain('billing');
    expect(JSON.parse(reply.text).fileIssues).toEqual([{ path: `${id}.json`, message: 'layout file is invalid' }]);
  });

  it('reads a pane’s in-scope folder and bindings', async () => {
    await user('layout_apply', {
      expectedRevision: revision(),
      patch: addPane('own-1', { type: 'agide/tasks', config: { folderId: inside }, bindings: { node: { value: inside }, follow: { context: 'node.current' }, size: { value: 2 }, all: { source: 'tree.node' } }, scope: mine }),
    });
    expect(value(await tool('layout_get')).layout.instances['own-1'], 'the pane keeps its folder and bindings').toEqual(stored().instances['own-1']);
  });

  it('gives the user every value', async () => {
    await userOpensForeignPanes();
    const result = await commands.invoke('layout_get', {}, ui);
    expect(result, 'the user reads the stored layout with the last change').toMatchObject({ ok: true, value: { layout: stored(), lastChange: { summary: expect.any(Array) } } });
  });

  it('learns that the layout changed, and not which values the change replaced', async () => {
    await userOpensForeignPanes();
    await user('layout_apply', { expectedRevision: revision(), patch: [{ op: 'replace', path: '/instances/inbox-1/config', value: {} }] });
    const reply = await tool('layout_get');
    expect(manager.get().lastChange?.summary.join('\n'), 'the summary for the user quotes the title').toContain(MARKER);
    expect(reply.text, 'the agent does not read the old title').not.toContain(MARKER);
    expect(value(reply).lastChange, 'the revision and the source are readable').toMatchObject({ revision: revision(), source: 'ui' });
  });

  it('gets the same reduced layout when it switches to one', async () => {
    await userOpensForeignPanes();
    const reply = await tool('layout_switch', { layoutId: stored().id });
    expect(reply.isError, 'the switch works').toBe(false);
    expect(reply.text, 'the returned layout names nothing of the other folder').not.toContain(MARKER);
  });

  it('cannot read a withheld value through a patch that tests, copies or moves it, or through the diff', async () => {
    await userOpensForeignPanes();
    const patches = {
      test: [{ op: 'test', path: '/instances/inbox-1/config', value: {} }],
      copy: [{ op: 'copy', from: '/instances/inbox-1/config/title', path: '/title' }],
      move: [{ op: 'move', from: '/instances/inbox-1/config', path: '/instances/main/config' }],
      replace: [{ op: 'replace', path: '/instances/inbox-1/config', value: {} }],
      retype: [{ op: 'replace', path: '/instances/file-1/type', value: 'agide/surface-host' }],
      'own folder': [{ op: 'replace', path: '/instances/inbox-1/config/folderId', value: mine }],
    };
    for (const [name, patch] of Object.entries(patches)) {
      expect((await tool('layout_validate', { patch })).text, `layout_validate with ${name}`).not.toContain(MARKER);
      expect((await apply(patch)).text, `layout_apply with ${name}`).not.toContain(MARKER);
      expect((await tool('layout_get')).text, `the layout after ${name}`).not.toContain(MARKER);
    }
  });

  it('cannot bring a withheld text into a pane type that a capture shows', async () => {
    await userOpensForeignPanes();
    const captured = async (): Promise<string[]> => {
      let hidden: string[] = [];
      capture = ({ masked }) => {
        hidden = [...masked()];
        return Promise.resolve({ data: '', width: 1, height: 1, masked: hidden });
      };
      await tool('ui_capture_window');
      return hidden;
    };
    expect(await captured(), 'the capture hides the inbox of the other folder').toContain('inbox-1');
    for (const type of ['agide/surface-host', 'agide/placeholder']) {
      const patch = [{ op: 'remove', path: '/instances/inbox-1/config/folderId' }, { op: 'replace', path: '/instances/inbox-1/type', value: type }];
      expect(await apply(patch), `the inbox as ${type}, with its title left withheld`).toMatchObject({ isError: true, text: expect.stringContaining('/instances/inbox-1/config/title') });
      expect(await captured(), `the inbox stays hidden after ${type}`).toContain('inbox-1');
    }
    expect((await apply([{ op: 'replace', path: '/instances/inbox-1', value: { type: 'agide/surface-host', version: '^1', configVersion: 1, config: { title: 'Mine' } } }])).isError, 'the pane takes another type with a config of the agent').toBe(false);
  });

  it('gets a refusal that names the limit for a change nested too deep', async () => {
    const lists = (levels: number): unknown => JSON.parse('['.repeat(levels) + ']'.repeat(levels));
    const inConfig = (levels: number) => [{ op: 'add', path: '/instances/main/config/lists', value: lists(levels) }];
    const refused = { isError: true, text: expect.stringMatching(/^invalid_input: .*nested deeper than/) };
    const before = stored();
    expect(await tool('layout_apply', { expectedRevision: revision(), document: { ...before, arrangement: lists(20_000) } }), 'a whole document').toMatchObject(refused);
    expect(await apply(inConfig(20_000)), 'the value of a patch').toMatchObject(refused);
    expect(await apply(inConfig(LAYOUT_MAX_NESTING)), 'a value that fits, at a place where it does not').toMatchObject(refused);
    // Each copy goes into the innermost object, so it doubles the depth.
    const deep = '/instances/main/config/deep';
    const copies = [{ op: 'add', path: deep, value: { next: {} } }, ...Array.from({ length: 12 }, (_, step) => ({ op: 'copy', from: deep, path: deep + '/next'.repeat(2 ** (step + 1)) }))];
    expect(await apply(copies), 'copies into each other').toMatchObject(refused);
    // Each value fits and goes into the innermost list of the one before. With the test they are as many operations as a patch may have.
    const grown = '/instances/main/config/grown';
    const adds = Array.from({ length: 199 }, (_, step) => ({ op: 'add', path: grown + '/0'.repeat(99 * step), value: lists(99) }));
    expect(await apply([...adds, { op: 'test', path: grown, value: 1 }]), 'a test of a value that the patch made too deep').toMatchObject(refused);
    expect(stored(), 'the layout is as it was').toEqual(before);
    expect((await apply(inConfig(3))).isError, 'a value of ordinary depth').toBe(false);
  });

  it('gets a diff that says which values changed, with only the readable ones quoted', async () => {
    await userOpensForeignPanes();
    const reply = value(await apply([{ op: 'replace', path: '/instances/inbox-1/config', value: { folderId: inside } }]));
    expect(reply.diff.changed, 'the old values are withheld, the new one is quoted').toEqual([{ instanceId: 'inbox-1', field: 'config', from: { folderId: WITHHELD, title: WITHHELD }, to: { folderId: inside } }]);
    expect(manager.get().lastChange?.summary.join('\n'), 'the notice of the user quotes what was replaced').toContain(MARKER);
    const undone = await tool('layout_undo');
    expect(undone.isError, 'the undo brings the pane of the other folder back only for the user').toBe(true);
    expect(undone.text, 'the refusal names nothing of the other folder').not.toContain(MARKER);
  });

  it('may undo a change of the user to a pane of another folder, and reads neither of its values', async () => {
    await userOpensForeignPanes();
    const path = stored().instances['file-1']?.config['path'];
    await user('layout_apply', { expectedRevision: revision(), patch: [{ op: 'replace', path: '/instances/file-1/config/path', value: `${MARKER}/2027.md` }] });
    const reply = await tool('layout_undo');
    expect(stored().instances['file-1']?.config['path'], 'the first path is back').toBe(path);
    expect(reply.text, 'the diff quotes neither path').not.toContain(MARKER);
    expect(value(reply).diff.changed, 'the diff names the pane that changed').toMatchObject([{ instanceId: 'file-1', field: 'config', from: { path: WITHHELD }, to: { path: WITHHELD } }]);
  });

  it('keeps the stored values of a pane it leaves alone, in a patch and in a whole document', async () => {
    await userOpensForeignPanes();
    const before = stored().instances;
    expect((await apply([{ op: 'replace', path: '/title', value: 'Agent' }])).isError, 'the patch is applied').toBe(false);
    expect(stored().instances, 'the patch changes no pane').toEqual(before);
    const { layout } = value(await tool('layout_get'));
    const sent = await tool('layout_apply', { expectedRevision: revision(), document: { ...layout, title: 'Agent again' } });
    expect(sent.isError, 'the document is applied').toBe(false);
    expect(stored(), 'the document changes the title only').toMatchObject({ title: 'Agent again', instances: before });
  });

  it('is refused a withheld value in another place, so that the stored one is neither copied nor lost', async () => {
    await userOpensForeignPanes();
    const before = stored();
    const renamed = await apply([{ op: 'copy', from: '/instances/inbox-1', path: '/instances/inbox-2' }, { op: 'add', path: '/arrangement/children/-', value: { tabs: { panes: ['inbox-2'] } } }]);
    expect(renamed, 'a copy of the pane').toMatchObject({ isError: true, text: expect.stringContaining('/instances/inbox-2/config/folderId') });
    const crossed = await apply([{ op: 'copy', from: '/instances/host-1/bindings/node', path: '/instances/main/bindings/node' }]);
    expect(crossed, 'a copy of the binding').toMatchObject({ isError: true, text: expect.stringContaining('/instances/main/bindings/node') });
    const scoped = await apply([{ op: 'add', path: '/instances/main/scope', value: WITHHELD }]);
    expect(scoped, 'a scope that nobody withheld').toMatchObject({ isError: true, text: expect.stringContaining('/instances/main/scope') });
    expect(stored(), 'nothing is applied').toEqual(before);
  });

  it.each(['floating', 'engineState'])('refuses an agent replacement of %s', async (key) => {
    const before = stored();
    expect((await apply([{ op: 'add', path: `/${key}`, value: [] }])).isError).toBe(true);
    expect(stored()).toEqual(before);
  });

  it.each(['billing/2026.md', 'another.md'])('reports a write over a withheld path as changed: %s', async (path) => {
    await userOpensForeignPanes();
    const patch = [{ op: 'replace', path: '/instances/file-1/config/path', value: path }];
    expect(value(await tool('layout_validate', { patch })).diff.changed).toHaveLength(1);
    const before = revision();
    expect((await apply(patch)).isError).toBe(false);
    expect(revision()).toBe(before + 1);
  });

  it('keeps the parts of a layout file that no tool shows', async () => {
    await user('layout_apply', { expectedRevision: revision(), document: { ...stored(), title: 'User', floating: [{ title: MARKER }] } });
    const reply = await tool('layout_get');
    expect(reply.text, 'the floating groups are not shown').not.toContain(MARKER);
    await apply([{ op: 'replace', path: '/title', value: 'Agent' }]);
    expect(stored(), 'the floating groups stay in the layout').toMatchObject({ title: 'Agent', floating: [{ title: MARKER }] });
  });

  describe('what a change may name', () => {
    it.each([
      ['the inbox of a folder', { type: 'agide/inbox' }],
      ['the tasks of a folder', { type: 'agide/tasks' }],
    ])('is refused %s outside its own, with the same answer for an unknown id', async (_name, instance) => {
      const foreign = await apply(addPane('probe', { ...instance, config: { folderId: theirs } }));
      const unknown = await apply(addPane('probe', { ...instance, config: { folderId: 'no-such-node' } }));
      expect(foreign, 'the other folder is out of scope').toMatchObject({ isError: true, text: expect.stringMatching(/^out_of_scope: /) });
      expect(unknown, 'an unknown folder gets the same answer').toEqual(foreign);
      expect((await apply(addPane('probe', { ...instance, config: { folderId: inside } }))).isError, 'a folder of its own is accepted').toBe(false);
    });

    it('may change a layout in which the user opened the inbox of another folder', async () => {
      await user('layout_apply', { expectedRevision: revision(), patch: addPane('inbox-1', { type: 'agide/inbox', config: { folderId: theirs } }) });
      expect((await apply([{ op: 'replace', path: '/title', value: 'Agent' }])).isError, 'the stored folder is not checked again').toBe(false);
      const retype = { op: 'replace', path: '/instances/inbox-1/type', value: 'agide/tasks' };
      expect(await apply([retype]), 'the withheld folder does not go with the pane to another type').toMatchObject({ isError: true, text: expect.stringMatching(/^invalid_input: /) });
      const named = await apply([retype, { op: 'replace', path: '/instances/inbox-1/config/folderId', value: theirs }]);
      expect(named, 'another pane type on the same folder is a new use of it').toMatchObject({ isError: true, text: expect.stringMatching(/^out_of_scope: /) });
    });

    it('is refused a scope of another folder, by a text that does not name the folder', async () => {
      const [foreign, unknown] = [await apply([{ op: 'add', path: '/instances/main/scope', value: theirs }]), await apply([{ op: 'add', path: '/instances/main/scope', value: 'no-such-node' }])];
      expect(foreign, 'a scope of the other folder').toMatchObject({ isError: true, text: expect.stringMatching(/^out_of_scope: instance main: its scope/) });
      expect(unknown, 'an unknown scope gets the same answer').toEqual(foreign);
      expect((await apply([{ op: 'add', path: '/instances/main/scope', value: inside }])).isError, 'a scope inside the folder is accepted').toBe(false);
    });

    it('cannot change a layout with a pane that the user scoped to another folder, and does not read that scope', async () => {
      await user('layout_apply', { expectedRevision: revision(), patch: addPane('ghost-1', { type: 'acme/ghost', scope: theirs }) });
      expect(value(await tool('layout_get')).layout.instances['ghost-1']?.scope, 'the scope is withheld').toBe(WITHHELD);
      const reply = await apply([{ op: 'replace', path: '/title', value: 'Agent' }]);
      expect(reply.text, 'the change is refused by the name of the pane').toMatch(/^out_of_scope: instance ghost-1: its scope/);
      expect(reply.text, 'the answer does not name the other folder').not.toContain(MARKER);
    });
  });

  describe('when the window shows another folder', () => {
    const calls: [string, unknown][] = [
      ['layout_apply', { expectedRevision: 1, patch: [{ op: 'replace', path: '/title', value: 'Agent' }] }],
      ['layout_undo', {}],
      ['layout_switch', { layoutId: 'pair' }],
    ];
    it.each(calls)('%s is refused and changes nothing', async (id, input) => {
      for (const [where, node] of [['another folder', theirs], ['a node that is gone', 'no-such-node']] as const) {
        context.set(MAIN_WINDOW, 'node.current', node);
        expect(await tool(id, input), `the window shows ${where}`).toMatchObject({ isError: true, text: expect.stringMatching(/^out_of_scope: /) });
      }
      context.clear(MAIN_WINDOW, 'node.current');
      expect(await tool(id, input), 'the window shows nothing').toMatchObject({ isError: true, text: expect.stringMatching(/^out_of_scope: /) });
      expect([manager.activeId(), revision()], 'the layout stays').toEqual(['session', 1]);
    });

    it('is refused once the node that the window shows moves out of the folder', async () => {
      context.set(MAIN_WINDOW, 'node.current', inside);
      expect((await apply([{ op: 'replace', path: '/title', value: 'One' }])).isError, 'the node lies in the folder').toBe(false);
      tree.move(inside, { parentId: theirs });
      expect(await apply([{ op: 'replace', path: '/title', value: 'Two' }]), 'the node lies in the other folder').toMatchObject({ isError: true, text: expect.stringMatching(/^out_of_scope: /) });
    });
  });

  it('opens to the side only a node of its folder', async () => {
    const answers = [await tool('ui_open_to_side', { nodeId: theirs }), await tool('ui_open_to_side', { nodeId: 'no-such-node' })].map((reply) => reply.text.split(':')[0]);
    expect(answers, 'another folder and an unknown id').toEqual(['out_of_scope', 'not_found']);
    expect(context.get(MAIN_WINDOW, 'node.secondary'), 'the window shows nothing new').toBeUndefined();
    expect((await tool('ui_open_to_side', { nodeId: inside })).isError, 'its own node').toBe(false);
    expect(context.get(MAIN_WINDOW, 'node.secondary'), 'the window shows the node').toBe(inside);
  });

  it('cannot read the shared context of the window', async () => {
    context.set(MAIN_WINDOW, 'node.current', theirs);
    expect(await tool('ui_get_context'), 'the command is for the window only').toEqual({ isError: true, text: 'not_found: no command ui_get_context' });
  });

  it('asks for a capture without the panes of other folders, and the user for one with all panes', async () => {
    await userOpensForeignPanes();
    const masks: (readonly string[])[] = [];
    capture = (request) => {
      masks.push(request.masked());
      return Promise.resolve({ data: 'AAAA', width: 1, height: 1, masked: request.masked(), unavailable: [] });
    };
    await tool('ui_capture_window');
    await commands.invoke('ui_capture_window', {}, ui);
    expect([...(masks[0] ?? [])].sort(), 'the agent sees the main surface only').toEqual(Object.keys(stored().instances).filter((id) => id !== 'main').sort());
    expect(masks[1], 'the user sees every pane').toEqual([]);
  });
});
