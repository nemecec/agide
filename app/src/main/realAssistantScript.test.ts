import { describe, expect, it, vi } from 'vitest';
import { ASSISTANT_DENY_RULES, assistantContribution } from '../core/assistant/launchContribution';

vi.mock('@playwright/test', () => ({ _electron: {} }));

type Status = 'passed' | 'failed' | 'recorded' | 'not run';
interface Check { status: Status; observed?: string; notObserved?: string }
interface Turn { answer: string; calls: { name: string; result: string; text?: string }[]; raw: string }
interface Script {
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

/** What the runs give when every barrier holds and the user has put the markers into the settings. */
const facts = () => ({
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
    const errors = { print: 'the run print stopped', terminal: 'the run terminal stopped', barriers: 'not chosen', names: 'not chosen' };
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
