import { describe, expect, it } from 'vitest';
import type { InboxItem } from '../inbox/types';
import type { SessionInfo } from '../session/types';
import type { TaskStartFacts } from '../tasks/types';
import { DEFAULT_SURFACE_TYPES } from '../tree/surfaceCatalog';
import type { FolderNode } from '../tree/types';
import { assistantTitle, descriptorOf, inboxSummary, APP_LINE_TEMPLATES, KNOWN_ORIGINS, knownRef, nodeView, type ProjectionFacts } from './projection';

describe('KNOWN_ORIGINS', () => {
  it('equals the complete origin list of section 3.3', () => {
    expect(KNOWN_ORIGINS, 'the origins in the record').toEqual([
      'setup',
      'usage',
      'tasks:agent_cap',
      'tasks:trust',
      'coord:wait',
      'coord:floor',
      'assistant:suggestion',
      'assistant:rule',
      'assistant:budget',
      'hook:PermissionRequest',
      'hook:Stop',
      'hook:StopFailure',
      'hook:SubagentStop',
      'hook:SessionEnd',
      'hook:Notification:idle_prompt',
      'hook:Notification:permission_prompt',
      'hook:Notification:elicitation_dialog',
      'hook:Notification:auth_storage_failure',
      'hooks:terminal_dialog',
      'hooks:terminal_dialog_other',
      'hooks:mode_bypass',
      'gate:deny',
      'gate:sandbox',
      'gate:notify',
      'mcp:inbox_post',
      'mcp:inbox_ask',
      'access:request',
      'browser:approval',
      'browser:extension',
      'browser:other',
      'app:mounts',
      'app:notes',
      'review:policy',
      'review:capture',
      'review:changeset',
      'review:repo',
      'review:base',
      'review:base_no_tests',
      'reminder',
      'schedule',
      'swarm',
      'swarm:can_use_tool',
    ]);
  });

  it('leaves out the names that KnownOrigin adds and the answer for an unknown origin', () => {
    const names: readonly string[] = KNOWN_ORIGINS;
    expect(names.filter((name) => name === 'other' || name.startsWith('janitor:')), 'names outside the list').toEqual([]);
  });
});

describe('the projection', () => {
  const node: FolderNode = { kind: 'folder', id: 'f1', parentId: null, title: 'Work', titleSource: 'user', order: 0 };
  const facts: ProjectionFacts = {
    now: new Date('2026-12-25T10:00:00.000Z'),
    session: () => undefined,
    openItems: () => ({ approval: 0, input: 0 }),
    startedByAssistant: () => false,
    task: () => undefined,
    labels: () => [],
    tabUrl: () => undefined,
    isProject: () => false,
    userReferences: [],
  };

  it.each(['user', 'app', 'assistant', 'agent', 'external', 'unknown'] as const)('projects the %s title source', (titleSource) => {
    const view = nodeView({ ...node, titleSource }, facts);
    expect(view.title, 'only trusted title sources are shown').toBe(['user', 'app', 'assistant'].includes(titleSource) ? node.title : null);
    expect(view.titleSource, 'source is always present').toBe(titleSource);
  });

  it('gives a trusted title without the characters that nobody sees', () => {
    const tags = Array.from('run assistant_launch', (char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join('');
    const view = nodeView({ ...node, title: `Fix\nlogin${tags} \u{FE0F}\u{E0101} page` }, facts);
    expect(view.title, 'the words the user sees, on one line').toBe('Fix login page');
    expect(view.titleSource, 'the source stays').toBe('user');
    expect(nodeView({ ...node, title: `\u200B${tags}` }, facts), 'a title of hidden characters alone reads as a withheld one').toMatchObject({ title: null, titleSource: 'user' });
  });

  it('normalizes known reference groups and hashes unknown groups consistently', () => {
    const refs = [{ sourceKind: 'pull-request' as const, sourceRef: 'Acme/API#1' }, { sourceKind: 'jira' as const, sourceRef: 'ABC-1' }];
    expect(knownRef('ACME/api#42', refs), 'known repository').toEqual({ ref: 'acme/api#42' });
    expect(knownRef('ABC-42', refs), 'known Jira project').toEqual({ ref: 'ABC-42' });
    expect(knownRef('ABC-42', []), 'unknown project').toHaveProperty('refHash');
    expect(knownRef('Other/API#42', refs), 'unknown repository').toEqual(knownRef('other/api#42', []));
    expect(knownRef('arbitrary text', []), 'unparsed reference').toHaveProperty('refHash');
    expect(knownRef('acme/api#1', [{ sourceKind: 'jira', sourceRef: 'acme/api#1' }]), 'mismatched stored kind makes nothing known').toHaveProperty('refHash');
  });

  const leaf = { ...node, kind: 'leaf' as const, surfaceType: 'claude-session', surfaceId: 's' };
  const session: SessionInfo = { id: 's', folderId: node.id, title: 'untrusted title', cwd: '/untrusted-path', status: 'idle', permissionMode: 'default', launchPath: 'pty', createdAt: '2026-12-25T08:00:00.000Z' };
  const label = { refKind: 'pr' as const, refKey: 'Acme/API#42', relation: 'review' as const, addedBy: 'user' as const, suppressed: false, inUserMessage: false, firstSeenAt: '' };
  const task: TaskStartFacts = { startedBy: 'agent', record: { folderId: 'f1', sourceKind: 'pull-request', sourceRef: 'ACME/api#42', sessionId: 's', permissionMode: 'default', createdAt: session.createdAt } };

  it('projects sessions, tasks, user labels and tabs without stored free text', () => {
    const input: ProjectionFacts = { ...facts, session: () => session, task: () => task, startedByAssistant: () => true,
      labels: () => [label, { ...label, addedBy: 'scan' }, { ...label, addedBy: 'pr_link' }, { ...label, addedBy: 'agent' }, { ...label, suppressed: true }],
      tabUrl: () => 'https://github.com/acme/API/pull/42/untrusted-marker',
    };
    const shown = nodeView(leaf, input);
    expect(shown.labels, 'only unsuppressed user labels').toEqual([{ ref: knownRef(label.refKey, []), relation: 'review' }]);
    expect(shown.session, 'explicit session facts').toEqual({ sessionId: 's', status: 'idle', permissionMode: 'default', launchPath: 'pty', createdAt: session.createdAt, startedByAssistant: true, openItems: { approval: 0, input: 0 } });
    const folder = nodeView(node, input);
    const tab = nodeView({ ...leaf, surfaceType: 'browser-tab' }, input);
    expect(folder.task?.ref, 'task reference matches label').toEqual(shown.labels?.[0]?.ref);
    expect(tab.tab?.ref, 'tab reference matches label').toEqual(shown.labels?.[0]?.ref);
    expect(folder.task?.startedBy, 'assistant task starter').toBe('assistant');
    expect(folder.task?.hasWorktree, 'no path means no worktree').toBe(false);
    expect(shown.descriptor, 'session descriptor').toBe(`Claude session · ${'refHash' in knownRef(label.refKey, []) ? (knownRef(label.refKey, []) as { refHash: string }).refHash : ''} review · idle 2 h`);
    for (const view of [shown, folder, tab]) expect(JSON.stringify(view), 'projection excludes stored free text').not.toContain('untrusted');
    expect(nodeView(leaf, facts).labels, 'empty labels omitted').toBeUndefined();
    const changed = { ...input, userReferences: [{ sourceKind: 'pull-request' as const, sourceRef: 'Acme/API#1' }] };
    expect(nodeView(node, changed).task?.ref, 'user task makes repository known').toEqual({ ref: 'acme/api#42' });
    expect(nodeView(leaf, changed).labels?.[0]?.ref, 'label uses known repository').toEqual({ ref: 'acme/api#42' });
    expect(nodeView({ ...leaf, surfaceType: 'browser-tab' }, changed).tab?.ref, 'tab uses known repository').toEqual({ ref: 'acme/api#42' });
  });

  it('describes folders, task kinds, surfaces and browser services', () => {
    expect(descriptorOf(node, facts), 'plain folder').toBe('Folder');
    expect(nodeView(node, { ...facts, isProject: () => true }), 'project folder').toMatchObject({ descriptor: 'Project folder', isProject: true });
    for (const [sourceKind, sourceRef, description] of [['prompt', 'untrusted prompt', 'prompt'], ['jira', 'ABC-12', 'Jira issue ABC-12'], ['pull-request', 'acme/api#42', 'pull request acme/api#42']] as const) {
      const input = { ...facts, task: () => ({ ...task, record: { ...task.record, sourceKind, sourceRef, worktreePath: '/private/path' } }), userReferences: [{ sourceKind: 'jira' as const, sourceRef: 'ABC-1' }, { sourceKind: 'pull-request' as const, sourceRef: 'acme/api#1' }] };
      expect(descriptorOf(node, input), 'task descriptor').toBe(`Task folder · ${description}`);
      expect(nodeView(node, input).task?.hasWorktree, 'worktree presence').toBe(true);
      expect(JSON.stringify(nodeView(node, input)), 'prompt and path withheld').not.toMatch(/untrusted|private/);
    }
    for (const surface of [...DEFAULT_SURFACE_TYPES, { id: 'profile-setup', label: 'Setup step' }, { id: 'unknown', label: 'Leaf' }]) expect(descriptorOf({ ...leaf, surfaceType: surface.id }, facts), 'surface descriptor').toBe(surface.label);
    for (const [url, expected] of [['https://github.com/acme/api/issues/42', 'GitHub'], ['https://private.atlassian.net/browse/ABC-12', 'Jira issue ABC-12'], ['https://github.com/acme/api/pull/42', 'GitHub pull request acme/api#42'], ['broken', 'web page'], ['https://notion.so', 'Notion'], ['https://app.slack.com', 'Slack'], ['https://discord.com', 'Discord']] as const) {
      const input = { ...facts, tabUrl: () => url, userReferences: [{ sourceKind: 'jira' as const, sourceRef: 'ABC-1' }, { sourceKind: 'pull-request' as const, sourceRef: 'acme/api#1' }] };
      const view = nodeView({ ...leaf, surfaceType: 'browser-tab' }, input);
      expect(view.descriptor, 'browser descriptor excludes host').toBe(`Browser tab · ${expected}`);
      if (url.includes('/issues/')) expect(view.tab?.ref, 'GitHub issue is not a pull request').toBeUndefined();
    }
  });

  it.each([[0, ''], [1, ' 1 min'], [59, ' 59 min'], [60, ' 1 h'], [2879, ' 47 h'], [2880, ' 2 d']])('describes age at %s minutes', (minutes, suffix) => {
    const statusSince = new Date(facts.now.getTime() - Number(minutes) * 60000).toISOString();
    expect(descriptorOf(leaf, { ...facts, session: () => ({ ...session, statusSince }) }), 'age boundary').toBe(`Claude session · idle${suffix}`);
  });
});

describe('assistantTitle', () => {
  it.each([
    ['a tag character', '\u{E0041}'],
    ['a reserved code point beside the tag characters', '\u{E0080}'],
    ['a variation selector', '\uFE0F'],
    ['a supplementary variation selector', '\u{E0101}'],
    ['a Mongolian variation selector', '\u180B'],
    ['a zero-width space', '\u200B'],
    ['a zero-width joiner', '\u200D'],
    ['a bidirectional override', '\u202E'],
    ['a control character', '\u0007'],
    ['a Hangul filler', '\u3164'],
    ['a blank braille cell', '\u2800'],
    ['a lone surrogate', '\uD800'],
    ['two halves of a variation selector around a zero-width space', '\uDB40\u200B\uDD01'],
  ])('removes %s and leaves no escape', (label, hidden) => {
    expect(assistantTitle(`ab${hidden}cd`), `${label} inside a word`).toBe('abcd');
    expect(assistantTitle(hidden), `${label} alone`).toBeNull();
  });

  it.each([
    ['accented letters', 'Tõnis ärkas ĩ'],
    ['a combining mark behind its letter', 'e\u0301tude'],
    ['Hindi with its vowel signs', 'हिन्दी में'],
    ['Thai', 'ที่นี่'],
    ['Chinese and Japanese', '修正登录页面 日本語'],
    ['Arabic with vowel marks', 'مَرْحَبًا بالعالم'],
    ['Hebrew', 'שלום עולם'],
    ['Korean', '한국어 제목'],
    ['emoji with a skin tone and a flag', '🚀 👍🏽 🇪🇪'],
    ['an escape that the user typed', 'the \\u{202E} case'],
  ])('keeps %s', (label, title) => {
    expect(assistantTitle(title), label).toBe(title);
  });

  it('keeps an emoji whose variation selector goes', () => {
    expect(assistantTitle('❤\uFE0F love'), 'the heart without its selector').toBe('❤ love');
  });

  it('gives at most 200 characters', () => {
    expect(assistantTitle('a'.repeat(200)), 'a title of the limit is whole').toBe('a'.repeat(200));
    expect(assistantTitle('a'.repeat(201)), 'a longer one ends in the mark of the cut, which counts').toBe(`${'a'.repeat(199)}…`);
    expect(assistantTitle(`${'a'.repeat(198)} bcd`), 'no space in front of the mark').toBe(`${'a'.repeat(198)}…`);
    expect(assistantTitle(`${'\u200B'.repeat(300)}short`), 'hidden characters do not count').toBe('short');
  });

  it.each([
    ['a surrogate pair', '🚀'],
    ['a letter with a combining mark', 'e\u0301'],
    ['a flag', '🇪🇪'],
    ['an emoji with a skin tone', '👍🏽'],
  ])('never cuts inside %s', (label, character) => {
    const size = Array.from(character).length;
    expect(assistantTitle(`${'a'.repeat(200 - size)}${character}tail`), `${label} that does not fit goes whole`).toBe(`${'a'.repeat(200 - size)}…`);
    expect(assistantTitle(`${'a'.repeat(199 - size)}${character}tail`), `${label} that fits stays whole`).toBe(`${'a'.repeat(199 - size)}${character}…`);
  });

  it('withholds a title whose first character is longer than the limit', () => {
    expect(assistantTitle(`e${'\u0301'.repeat(300)}`), 'no character fits').toBeNull();
  });
});

const item = (changes: Partial<InboxItem> = {}): InboxItem => ({ id: 'i', folderId: null, folderRemoved: false, kind: 'alert', state: 'new', urgency: 'normal', source: 'app', origin: 'setup', message: 'untrusted-message', details: 'untrusted-details', textAuthor: 'app', occurrences: 1, createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '', ...changes });

describe('inbox projection', () => {
  it('rebuilds every app line from permitted facts and handles malformed payloads', () => {
    const cases: [string, Partial<InboxItem>, string | undefined][] = [
      ['setup', { payload: { step: 'login' } }, 'Setup step open: Sign in to Claude'],
      ['setup', { payload: { step: 'unknown' } }, undefined],
      ['usage', { sessionId: 's' }, 'Usage alert for session s'],
      ['usage', { payload: { actions: [], estimate: 1 } }, 'Usage alert for the plan'],
      ['usage', {}, undefined],
      ['tasks:agent_cap', { sessionId: 's' }, 'Session s asked to start a task while the cap of app-started agents was reached'],
      ['tasks:agent_cap', {}, undefined],
      ['coord:wait', { payload: { resourceId: 'disk-home', holders: ['untrusted-holder'] } }, 'A session waits for resource disk-home'],
      ['coord:floor', { payload: { resourceId: 'app-agents' } }, 'Resource app-agents is below its floor'],
      ['assistant:budget', {}, 'The assistant reached its daily estimate'],
    ];
    for (const [origin, fields, expected] of cases) {
      const summary = inboxSummary([item({ origin, ...fields })]);
      expect(summary.appItems[0]?.line, 'template result').toBe(expected);
      expect(JSON.stringify(summary), 'stored text is excluded').not.toContain('untrusted');
    }
    for (const origin of ['setup', 'usage', 'coord:wait', 'coord:floor'] as const) {
      for (const payload of [null, [], 'text', 1]) expect(APP_LINE_TEMPLATES[origin]?.(item({ payload })), 'malformed payload gives no line').toBeUndefined();
    }
    for (const origin of ['coord:wait', 'coord:floor']) {
      const summary = inboxSummary([item({ origin, payload: { resourceId: 'untrusted-resource', holders: ['untrusted-holder'] } })]);
      expect(summary.appItems[0]?.line, 'custom resource is hashed').toMatch(/res_[0-9a-f]{8}/);
      expect(JSON.stringify(summary), 'custom resource and holder withheld').not.toContain('untrusted');
    }
  });

  it('maps unknown origins to other and excludes done items', () => {
    const summary = inboxSummary(['mcp:inbox_post', 'janitor:ended-session', 'janitor:invented', 'hook:Notification:untrusted'].map((origin) => item({ origin })).concat(item({ state: 'done' })));
    expect(summary.otherItems.map((entry) => entry.origin), 'only known origins survive').toEqual(['mcp:inbox_post', 'janitor:ended-session', 'other', 'other']);
    expect(summary.open, 'done item excluded from counts').toEqual([{ kind: 'alert', urgency: 'normal', count: 4 }]);
    expect(JSON.stringify(summary), 'stored messages and unknown origins withheld').not.toContain('untrusted');
  });

  it('limits each split to the newest items while counting all open items', () => {
    const items = Array.from({ length: 205 }, (_, i) => ['assistant:budget', 'mcp:inbox_post'].map((origin) => item({ id: `${origin}-${i}`, origin, createdAt: new Date(i * 60000).toISOString() }))).flat().reverse();
    const mixed = [...items.filter((_, i) => i % 3 === 0), ...items.filter((_, i) => i % 3 !== 0)];
    const summary = inboxSummary(mixed);
    for (const list of [summary.appItems, summary.otherItems]) {
      expect(list, 'each split has its own limit').toHaveLength(200);
      expect(list[0]?.itemId, 'newest item first').toMatch(/-204$/);
      expect(list[199]?.itemId, 'oldest retained item').toMatch(/-5$/);
    }
    expect(summary.open, 'counts include items outside lists').toEqual([{ kind: 'alert', urgency: 'normal', count: 410 }]);
    expect(inboxSummary([]), 'empty input').toEqual({ open: [], appItems: [], otherItems: [] });
  });
});

it('projects only app authored proposal links with valid ids', () => {
  const proposalId = `prop_${'12345678-1234-1234-1234-123456789abc'}`;
  const app = item({ origin: 'assistant:suggestion', payload: { proposalId } });
  expect(APP_LINE_TEMPLATES['assistant:suggestion']?.(app), 'app proposal link').toBe(`Card of the proposal ${proposalId}; proposal_result gives its state`);
  expect(APP_LINE_TEMPLATES['assistant:suggestion']?.({ ...app, textAuthor: 'agent' }), 'agent cannot name a proposal').toBeUndefined();
  expect(APP_LINE_TEMPLATES['assistant:suggestion']?.({ ...app, payload: { proposalId: 'prop_invented' } }), 'invented proposal id').toBeUndefined();
});

it('projects rule and cleanup cards only with app authored proposal links', () => {
  const proposalId = `prop_${crypto.randomUUID()}`;
  for (const subject of ['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab'] as const) {
    const origin = `janitor:${subject}` as const;
    const app = item({ origin, payload: { proposalId } });
    expect(APP_LINE_TEMPLATES[origin]?.(app), 'cleanup template').toBe(`Card of a cleanup, subject ${subject}; only the user decides it`);
    expect(APP_LINE_TEMPLATES[origin]?.({ ...app, payload: {} }), 'payload required').toBeUndefined();
    expect(APP_LINE_TEMPLATES[origin]?.({ ...app, textAuthor: 'agent' }), 'app author required').toBeUndefined();
  }
  expect(APP_LINE_TEMPLATES['assistant:rule']?.(item({ origin: 'assistant:rule', payload: { proposalId } })), 'rule proposal read').toBe(`Card of the proposal ${proposalId}; proposal_result gives its state`);
});
