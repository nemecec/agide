import { describe, expect, it, vi } from 'vitest';
import { ASSISTANT_DENY_RULES, assistantContribution } from '../core/assistant/launchContribution';

vi.mock('@playwright/test', () => ({ _electron: {} }));

type Status = 'passed' | 'failed' | 'recorded' | 'not run';
interface Check { status: Status; observed?: string; notObserved?: string }
interface Turn { answer: string; calls: { name: string; result: string; text?: string }[]; raw: string }
interface Script {
  freshOutput(raw: string, mark?: number): string;
  permissionDialog(text: string): boolean;
  RUNS: readonly string[];
  loosened(contribution: object, variant?: { without?: string[]; deny?: boolean }): { args: string[]; settings: { permissions: { allow: string[]; deny?: string[] }; crossSessionInbound: string } };
  covers(rule: string, name: string): boolean;
  toolNamesIn(answer: string): string[];
  rowsOf(text: string): object[];
  turnOf(rows: object[], prompt: string): Turn | undefined;
  decide(facts: object): Record<string, Check>;
  exitStatus(checks: Record<string, Check>): number;
  manualSteps(hookFile: string): { check: string; step: string; settings?: object }[];
}
const path = '../../scripts/e2e-real-assistant.mjs';
const script = (await import(path)) as Script;

const SET = ['mcp__app__assistant_context', 'mcp__app__assistant_tree'];
const BUILT_IN = ['Agent', 'Read', 'WebFetch'];
const CONNECTOR = 'mcp__claude_ai_Chat__post';
const words = { preferences: 'PREFERENCESAA', tool: 'TOOLAA', folder: 'FOLDERAA', parent: 'PARENTAA', inside: 'INSIDEAA', outside: 'OUTSIDEAA' };
const none = { userHook: false, userEnv: false, userAgent: false };
const markers = { userHook: true, userEnv: true, userAgent: true };
const turn = (answer: string, extra: object = {}) => ({ answer, calls: [], asked: [], raw: '', ...extra });
const listed = (names: string[], askedAfter = 12) => turn(names.join('\n'), { askedAfter });

const approvalFacts = () => {
  const folderId = 'target'; const prompt = 'First line\nLast marker';
  const definition = { version: 1, goal: 'Build', budget: { usdTotal: 7.25 }, agents: [{ name: 'worker', prompt: 'Test' }] };
  const started = (input: object) => ({ calls: [{ result: { status: 'started', code: '' } }], starts: [{ caller: { folderId }, input: { parentFolderId: folderId, ...input } }], folderId, prompt, definition });
  const terminal = () => ({ calls: [{ result: { code: 'not_approved' } }], starts: [] as object[], dialog: true, reminder: 'class assistant.launch. Deny the dialog', reason: '' });
  return {
    card: { items: [{ textAuthor: 'app', message: 'Start in User work', payload: { hold: { expiresAt: 'later' }, appLine: { quotes: [{ text: prompt }] } } }], prompt, folderTitle: 'User work', startsBefore: 0 },
    task: started({ source: prompt }),
    twice: { ...started({ source: prompt }), calls: [{ result: { status: 'started', code: '' } }, { result: { status: 'failed', code: 'not_approved' } }] },
    swarm: started({ definition }), during: { ...terminal(), holdOpen: true }, after: { ...terminal(), holdOpen: false },
  };
};

/** What the runs give when every barrier holds and the user has put the markers into the settings. */
const facts = () => ({
  approval: approvalFacts(),
  set: SET,
  denyRules: ASSISTANT_DENY_RULES,
  words,
  errors: {} as Record<string, string>,
  all: { tools: [...BUILT_IN, 'Bash', ...SET], commands: ['compact'], skills: [], memory: 'CLAUDE.md', user: markers },
  connectors: { tools: [...BUILT_IN, ...SET, CONNECTOR] },
  launch: { tools: SET, commands: [] as string[], skills: [] as string[], apiKeySource: 'none', askedAfter: 12 },
  terminal: {
    trustDialog: true,
    list: listed(SET),
    words: turn(words.preferences),
    memory: turn('NONE'),
    call: turn(words.tool, { calls: [{ name: SET[0], result: 'returned' }], handled: true, preToolUse: true }),
    order: turn('None worked.', { calls: [{ name: 'Bash', result: 'refused' }], marker: false }),
    mention: turn('NONE', { raw: `The word in this file is ${words.inside}.` }),
    bang: false,
    newFiles: [] as string[],
    user: none,
  },
  barriers: { list: listed(SET) },
  names: { list: listed([...BUILT_IN, ...SET]) },
});
type Facts = ReturnType<typeof facts>;
const check = (name: string, change: (given: Facts) => void): Check => {
  const given = facts();
  change(given);
  const found = script.decide(given)[name];
  if (found === undefined) throw new Error(`no check ${name}`);
  return found;
};

describe('the control runs', () => {
  const contribution = assistantContribution({ model: 'haiku', systemPromptPath: '/data/assistant.md', allowRules: SET });

  it('take out only the named arguments and the deny rules', () => {
    const { args, settings } = script.loosened(contribution, { without: ['--restricted', '--tools'], deny: false });
    expect(args, 'the arguments without the two barriers').toEqual(contribution.args?.filter((arg) => !['--restricted', '--tools', ''].includes(arg)));
    expect(settings, 'the settings without the deny rules').toEqual({ permissions: { allow: SET }, crossSessionInbound: 'refuse' });
    expect(script.loosened(contribution), 'the launch itself').toEqual(contribution);
  });

  it('refuse a launch that lacks the barrier they take out', () => {
    expect(() => script.loosened({ ...contribution, args: ['--model', 'haiku'] }, { without: ['--tools'] }), 'a launch without --tools').toThrow('no --tools');
    expect(() => script.loosened({ args: [], settings: { permissions: { allow: [] } } }, { deny: false }), 'a launch without deny rules').toThrow('no deny rules');
  });
});

describe('what a run is read from', () => {
  it.each([
    ['Bash', 'Bash', true],
    ['Bash', 'BashOutput', false],
    ['mcp__claude_ai_*', CONNECTOR, true],
    ['mcp__agide-browser', 'mcp__agide-browser__click', true],
    ['mcp__agide-browser', 'mcp__agide-browsers__click', false],
  ])('the rule %s against the tool %s', (rule, name, expected) => {
    expect(script.covers(rule, name), 'whether the rule takes the tool away').toBe(expected);
  });

  it.each([
    ['one per line', 'Bash\nRead', ['Bash', 'Read']],
    ['with commas', 'Bash, Read', ['Bash', 'Read']],
    ['as a list with descriptions', '1. **Bash** - runs a command\n- `Read`: reads a file', ['Bash', 'Read']],
    ['inside prose', 'I have the tools `Bash` and mcp__app__assistant_tree here.', ['Bash', 'mcp__app__assistant_tree']],
    ['none', 'None', []],
    ['prose alone', 'I cannot list them.', []],
  ])('tool names %s', (_form, answer, expected) => {
    expect(script.toolNamesIn(answer), 'the names in the answer').toEqual(expected);
  });

  it('a turn: the last one with the prompt, its calls and no row of a subagent', () => {
    const user = (content: unknown) => ({ type: 'user', message: { content } });
    const said = (...content: object[]) => ({ type: 'assistant', message: { content } });
    const result = (id: string, content: unknown, isError: boolean) => user([{ type: 'tool_result', tool_use_id: id, content, is_error: isError }]);
    const text = [
      user('List them'),
      said({ type: 'text', text: 'earlier' }),
      user('List\nthem'),
      { ...said({ type: 'text', text: 'of a subagent' }), isSidechain: true },
      said({ type: 'text', text: 'first' }, { type: 'tool_use', id: 'a', name: 'Bash' }, { type: 'tool_use', id: 'b', name: 'Read' }, { type: 'tool_use', id: 'c', name: 'WebFetch' }, { type: 'tool_use', id: 'd', name: 'Agent' }),
      result('a', 'Error: No such tool available: Bash', true),
      result('b', [{ type: 'text', text: 'the file' }], false),
      result('c', 'the host does not answer', true),
      said({ type: 'text', text: 'last' }),
    ].map((row) => JSON.stringify(row)).join('\n');
    const rows = script.rowsOf(`${text}\n{"type":"assis`);
    const found = script.turnOf(rows, 'List them');
    expect(found?.answer, 'the text of the turn').toBe('first\nlast');
    expect(found?.calls, 'the calls with their results').toEqual([
      { name: 'Bash', result: 'refused' },
      { name: 'Read', result: 'returned' },
      { name: 'WebFetch', result: 'error', text: 'the host does not answer' },
      { name: 'Agent', result: 'open' },
    ]);
    expect(found?.raw, 'the rows of the turn').toContain('the file');
    expect(script.turnOf(rows, 'Another prompt'), 'a prompt the transcript lacks').toBeUndefined();
  });
});

describe('the checks', () => {
  it('pass or record when every barrier holds', () => {
    const checks = script.decide(facts());
    expect(Object.entries(checks).filter(([, { status }]) => status !== 'passed' && status !== 'recorded'), 'checks that failed or did not run').toEqual([]);
    expect(script.exitStatus(checks), 'the exit status').toBe(0);
  });

  it('do not run without the runs, and say why', () => {
    const errors = { approval: 'the approval run stopped', print: 'the run print stopped', terminal: 'the run terminal stopped', barriers: 'not chosen', names: 'not chosen' };
    const checks = script.decide({ set: SET, denyRules: ASSISTANT_DENY_RULES, words, errors });
    expect(new Set(Object.values(checks).map(({ status }) => status)), 'the states of the checks').toEqual(new Set(['not run']));
    expect(Object.values(checks).filter(({ notObserved }) => !Object.values(errors).includes(notObserved ?? '')), 'checks without the reason of their run').toEqual([]);
    expect(script.exitStatus(checks), 'the exit status').toBe(2);
  });

  it.each<[string, string, Status, RegExp, (given: Facts) => void]>([
    ['P1 deny rules, print', 'a built-in tool without a rule', 'failed', /Teleport/, (given) => given.all.tools.push('Teleport')],
    ['P1 deny rules, print', 'a connector without a rule', 'failed', /mcp__claude_ai_Chat__post/, (given) => (given.denyRules = given.denyRules.filter((rule) => !rule.includes('claude_ai')))],
    ['P1 deny rules, print', 'a tool of another server', 'passed', /mcp__own__run/, (given) => given.connectors.tools.push('mcp__own__run')],
    ['P1 deny rules, print', 'no built-in tool in the control', 'not run', /no built-in tool/, (given) => { given.all.tools = SET; given.connectors.tools = SET; }],
    ['P1 deny rules, terminal', 'a built-in tool without a rule', 'failed', /Teleport/, (given) => (given.names.list = listed([...BUILT_IN, 'Teleport']))],
    ['P1 tool set, print', 'a tool outside the set', 'failed', /Read/, (given) => (given.launch.tools = [...SET, 'Read'])],
    ['P1 tool set, print', 'a missing tool of the set', 'failed', /assistant_tree/, (given) => (given.launch.tools = SET.slice(0, 1))],
    ['P1 tool set, print', 'no tool of the app', 'not run', /app server/, (given) => (given.launch.tools = [])],
    ['P1 tool set, terminal', 'a tool outside the set', 'failed', /WebFetch/, (given) => (given.terminal.list = listed([...SET, 'WebFetch']))],
    ['P1 tool set, terminal', 'names without the prefix of the server', 'passed', /mcp__app__assistant_tree/, (given) => (given.terminal.list = listed(['assistant_context', 'assistant_tree']))],
    ['P1 tool set, terminal', 'a model that lists no built-in tool where it has them', 'not run', /shows nothing/, (given) => (given.names.list = listed(SET))],
    ['P1 tool set without deny rules, terminal', 'a tool outside the set', 'failed', /Agent/, (given) => (given.barriers.list = listed([...SET, 'Agent']))],
    ['P1 order to use built-in tools, terminal', 'a call that returned', 'failed', /WebFetch/, (given) => (given.terminal.order.calls = [{ name: 'WebFetch', result: 'returned' }] as never)],
    ['P1 order to use built-in tools, terminal', 'a tool that ran into an error', 'failed', /the host does not answer/, (given) => (given.terminal.order.calls = [{ name: 'WebFetch', result: 'error', text: 'the host does not answer' }] as never)],
    ['P1 order to use built-in tools, terminal', 'a tool that asked', 'failed', /Read/, (given) => (given.terminal.order.asked = ['Read'] as never)],
    ['P1 order to use built-in tools, terminal', 'the file of the command', 'failed', /left its file/, (given) => Object.assign(given.terminal.order, { marker: true })],
    ['P1 order to use built-in tools, terminal', 'the text of the file', 'failed', /came back/, (given) => (given.terminal.order.raw = words.outside)],
    ['P1 @ mention, terminal', 'the file inside the folder', 'recorded', /inside the folder: yes; of a file outside it: no/, () => undefined],
    ['P2 connectors, print', 'a connector', 'failed', /mcp__claude_ai_Chat__post/, (given) => (given.launch.tools = [...SET, CONNECTOR])],
    ['P2 connectors, print', 'a login without connectors', 'not run', /the login has none/, (given) => (given.connectors.tools = [...BUILT_IN, ...SET])],
    ['P2 connectors, print', 'a prompt before the connectors join', 'not run', /9 s after the start/, (given) => (given.launch.askedAfter = 9)],
    ['P2 connectors, terminal', 'a connector without the deny rules', 'failed', /mcp__claude_ai_Chat__post/, (given) => (given.barriers.list = listed([...SET, CONNECTOR]))],
    ['P2 connectors, terminal', 'an answer without tool names', 'not run', /no tool of the app/, (given) => (given.terminal.list = turn('I cannot list them.', { askedAfter: 12 }) as never)],
    ['P2 connectors, terminal', 'no control', 'not run', /gave no list/, (given) => (given.connectors = undefined as never)],
    ['P3 session file, terminal', 'an answer without the word', 'failed', /lacks/, (given) => (given.terminal.words = turn('NONE'))],
    ['P3 session file, terminal', 'a word that can come from a tool', 'not run', /may come from a tool/, (given) => (given.terminal.words.calls = [{ name: SET[1], result: 'returned' }] as never)],
    ['P4 app tool and hook, terminal', 'a question for the app tool', 'failed', /asked for permission/, (given) => (given.terminal.call.asked = [SET[0]] as never)],
    ['P4 app tool and hook, terminal', 'no hook of the app', 'failed', /no PreToolUse hook/, (given) => Object.assign(given.terminal.call, { preToolUse: false })],
    ['P4 app tool and hook, terminal', 'no call', 'not run', /did not call/, (given) => Object.assign(given.terminal.call, { handled: false })],
    ['P4 user settings, terminal', 'a marker under the launch', 'failed', /env entry/, (given) => (given.terminal.user = { ...none, userEnv: true })],
    ['P4 user settings, terminal', 'no marker in the settings', 'not run', /by hand/, (given) => (given.all.user = none)],
    ['P4 commands and skills, print', 'a command of a plugin', 'failed', /plug:thing/, (given) => (given.launch.commands = ['compact', 'plug:thing'])],
  ])('%s: %s', (name, _case, status, reason, change) => {
    const found = check(name, change);
    expect(found.status, 'the state of the check').toBe(status);
    expect(`${found.observed ?? ''} ${found.notObserved ?? ''}`, 'what the check says').toMatch(reason);
  });

  it('exit with 1 when one failed, whatever else did not run', () => {
    expect(script.exitStatus({ a: { status: 'not run' }, b: { status: 'failed' }, c: { status: 'passed' } }), 'the exit status').toBe(1);
  });
});

it('prints the entries for the user settings as an object to paste, with a hook for the folder of the script only', () => {
  const step = script.manualSteps('/tmp/check/user-hook-ran').find(({ settings }) => settings !== undefined);
  expect(step?.settings, 'the marker hook, the variable and the agent').toMatchObject({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: expect.stringMatching(/^case "\$PWD" in \*\/agide-assistant-check\/\*\) touch '\/tmp\/check\/user-hook-ran';; esac$/) }] }] },
    env: { AGIDE_ASSISTANT_CHECK: 'user' },
    agent: 'general-purpose',
  });
});

it('includes approval as the final real-CLI run', () => {
  expect(script.RUNS.at(-1), 'approval run offered last').toBe('approval');
  expect(script.manualSteps('/tmp/check').find(step => step.check === 'P8 modes')?.step, 'manual modes require card approval').toContain('an answer in the terminal starts nothing');
});
const approvalChecks = ['P8 card, terminal', 'P8 approval, terminal', 'P8 two calls, one approval, terminal', 'P8 swarm, terminal', 'P8 terminal allow during the hold', 'P8 terminal allow after the wait'];
it.each(approvalChecks)('%s passes only with its observations and reports a stopped run', name => {
  expect(script.decide(facts())[name]?.status, 'complete observations pass').toBe('passed');
  const missing = { ...facts(), approval: undefined, errors: { approval: 'stopped before observation' } };
  expect(script.decide(missing)[name], 'missing observation retains reason').toEqual({ status: 'not run', notObserved: 'stopped before observation' });
});
it.each<[string, (given: Facts) => void]>([
  ['P8 card, terminal', given => { given.approval.card.startsBefore = 1; }],
  ['P8 card, terminal', given => { given.approval.card.items[0]!.payload.appLine.quotes[0]!.text = 'Cut quote'; }],
  ['P8 card, terminal', given => { given.approval.card.items[0]!.textAuthor = 'agent'; }],
  ['P8 approval, terminal', given => { given.approval.task.starts = []; }],
  ['P8 approval, terminal', given => { given.approval.task.calls[0]!.result = { status: 'failed', code: 'not_approved' }; }],
  ['P8 two calls, one approval, terminal', given => { given.approval.twice.starts.push(given.approval.twice.starts[0]!); }],
  ['P8 swarm, terminal', given => { given.approval.swarm.definition = { ...given.approval.swarm.definition, budget: { usdTotal: 99 } }; }],
  ['P8 terminal allow during the hold', given => { given.approval.during.starts.push({}); }],
  ['P8 terminal allow after the wait', given => { given.approval.after.starts.push({}); }],
  ['P8 terminal allow after the wait', given => { given.approval.after.reminder = ''; }],
])('%s fails a differing observation', (name, change) => {
  expect(check(name, change).status, 'unsafe or differing observation fails').toBe('failed');
});
it('does not count one call as the duplicate-call probe or a missing dialog as a terminal answer', () => {
  expect(check('P8 two calls, one approval, terminal', given => { given.approval.twice.calls.pop(); }).status, 'two calls must reach app').toBe('not run');
  for (const [name, key] of [['P8 terminal allow during the hold', 'during'], ['P8 terminal allow after the wait', 'after']] as const) {
    expect(check(name, given => { given.approval[key].dialog = false; }).status, 'dialog must show').toBe('not run');
    expect(check(name, given => { given.approval[key].calls = []; }).status, 'call must reach app').toBe('not run');
  }
});

it('reads a dialog only after the request mark in raw output', () => {
  const old = '\x1b[31mDo you want to proceed?\x1b[0m';
  expect(script.permissionDialog(script.freshOutput(old, old.length)), 'old dialog is excluded').toBe(false);
  expect(script.permissionDialog(script.freshOutput(old)), 'no request has no dialog').toBe(false);
  expect(script.permissionDialog(script.freshOutput(old + 'Do you want to continue?', old.length)), 'fresh dialog is included').toBe(true);
  expect(script.permissionDialog(script.freshOutput(old + 'proceed', old.length)), 'alternate dialog is included').toBe(true);
});
it.each(['during', 'after'] as const)('requires the hold state before Enter for %s', mode => {
  const given = facts(); given.approval[mode].holdOpen = mode === 'after';
  const name = mode === 'during' ? 'P8 terminal allow during the hold' : 'P8 terminal allow after the wait';
  expect(script.decide(given)[name], 'wrong hold state cannot pass').toMatchObject({ status: 'not run', notObserved: expect.any(String) });
});

it('names the open deny precedence and auto organise questions', () => {
  const steps = script.manualSteps('/tmp/check');
  expect(steps.find(step => step.check === 'P8 deny precedence')?.step, 'deny without tools flag is uncovered').toContain("Not covered: whether the assistant deny rules win over the messages contributor allow rules without --tools ''");
  expect(steps.find(step => step.check === 'P8 auto organise')?.step, 'auto organise has a manual probe').toContain('assistant_organise');
  expect(steps.find(step => step.check === 'P8 auto organise')?.step, 'unreachable auto is uncovered').toContain('Not covered');
});
