import { describe, expect, it } from 'vitest';
import { ACTION_CLASSES } from './classTable';
import { runGate } from './gateRun';
import { effectiveMode, ToolCallInspector } from './inspector';
import type { ActionClassId, GateFile, OutwardMode, PreToolUsePayload } from './types';

type Outward = Partial<Record<ActionClassId, OutwardMode>>;

const inspector = new ToolCallInspector();
const gate = (outward: Outward = {}, over: Partial<GateFile> = {}): GateFile => ({ schema: 1, sessionId: 's1', table: ACTION_CLASSES, outward, allowedHosts: ['github.com', '*.example.org'], inboxDir: '/inbox', ...over });
const call = (tool_name: string, tool_input: unknown, permission_mode = 'auto'): PreToolUsePayload => ({ hook_event_name: 'PreToolUse', session_id: 's1', permission_mode, tool_name, tool_input });
const decide = (tool: string, input: unknown, outward: Outward = {}, mode = 'auto') => inspector.inspect(call(tool, input, mode), gate(outward));
const bash = (command: string, outward: Outward = {}, mode = 'auto') => decide('Bash', { command }, outward, mode);

describe('the decision for each outward mode', () => {
  it.each([
    ['allow', 'none'],
    ['notify', 'none'],
    ['draft', 'ask'],
    ['approve', 'ask'],
    ['deny', 'deny'],
  ] as const)('a class in mode %s gets %s', (mode, decision) => {
    expect(bash('npm publish', { 'package.publish': mode }), 'the decision with its class').toMatchObject({ decision, classId: 'package.publish' });
  });

  it.each([
    ['allow', 'none'],
    ['notify', 'none'],
    ['draft', 'deny'],
    ['approve', 'deny'],
    ['deny', 'deny'],
  ] as const)('a class in mode %s gets %s under bypass', (mode, decision) => {
    expect(bash('npm publish', { 'package.publish': mode }, 'bypassPermissions'), 'the decision with its class').toMatchObject({ decision, classId: 'package.publish' });
  });

  it.each(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', undefined])('asks for an outward action when the payload names the mode %s', (mode) => {
    const payload = { ...call('Bash', { command: 'git push' }), permission_mode: mode } as PreToolUsePayload;
    expect(inspector.inspect(payload, gate()), 'the push asks').toMatchObject({ decision: 'ask', classId: 'git.push' });
  });

  it('asks for a class whose stored mode is no mode of the app', () => {
    for (const mode of ['sometimes', '', 'constructor', 7]) {
      expect(bash('git push', { 'git.push': mode as OutwardMode }), `the stored mode ${JSON.stringify(mode)}`).toMatchObject({ decision: 'ask', mode: 'approve', classId: 'git.push' });
    }
  });

  it('asks for a class whose table row names a default that is no mode of the app', () => {
    const table = ACTION_CLASSES.map((row) => (row.id === 'git.push' ? { ...row, defaultMode: 'later' as OutwardMode } : row));
    expect(inspector.inspect(call('Bash', { command: 'git push' }), gate({}, { table })), 'the push asks').toMatchObject({ decision: 'ask', mode: 'approve' });
  });

  it('gives the user the class, the mode and what is unknown in the reason of an ask', () => {
    expect(bash('git push'), 'a class of the table').toMatchObject({ reason: 'Needs approval: git push (git.push, approve)' });
    expect(decide('mcp__srv__wipe', {}), 'an unknown tool').toMatchObject({ reason: 'Needs approval: unknown MCP tool (mcp.other, draft)' });
    expect(decide('mcp__claude_ai_Other__make', {}), 'an unknown connector tool').toMatchObject({ reason: 'Needs approval: unknown connector tool (connector.unknown, draft)' });
    expect(decide('Bash', { command: 3 }), 'an unreadable command').toMatchObject({ reason: 'Needs approval: command the gate cannot read (shell.opaque, approve)' });
    expect(decide('Bash', { command: 'ls', allowed_domains: [] }), 'a per-command host list').toMatchObject({ reason: 'Needs approval: a per-command host list (shell.opaque, approve)' });
    expect(bash('git push', {}, 'bypassPermissions'), 'under bypass').toMatchObject({ reason: 'git push (git.push, approve) is not allowed under bypass mode; the action needs a person to approve it.' });
    expect(inspector.inspect(call('RemoteTrigger', {}), gate({}, { table: [] })), 'a class without a row is named by its id').toMatchObject({ reason: 'Needs approval: builtin.outward (builtin.outward, approve)' });
  });
});

describe('a command line with several classes', () => {
  const MODES: readonly OutwardMode[] = ['allow', 'notify', 'draft', 'approve', 'deny'];
  const pairs = MODES.flatMap((left, l) => MODES.flatMap((right, r) => (l < r ? [[left, right] as const] : [])));

  it.each(pairs)('takes %s and %s as the stricter of the two, in either order', (mild, strict) => {
    const outward: Outward = { 'package.publish': mild, 'remote.shell': strict };
    const expected = bash('ssh host ls', outward);
    expect(bash('npm publish; ssh host ls', outward).decision, 'the milder class first').toBe(expected.decision);
    expect(bash('ssh host ls; npm publish', outward).decision, 'the stricter class first').toBe(expected.decision);
    if (expected.decision !== 'none') {
      expect(bash('npm publish; ssh host ls', outward), 'the stricter class is named').toEqual(expected);
      expect(bash('ssh host ls; npm publish', outward), 'the stricter class is named in the other order').toEqual(expected);
    }
  });

  it('records the class to notify about when nothing asks', () => {
    for (const command of ['gh pr view 1; npm publish', 'npm publish; gh pr view 1']) {
      expect(bash(command, { 'package.publish': 'notify' }), command).toMatchObject({ decision: 'none', classId: 'package.publish' });
    }
  });

  it('keeps the class of the command next to a per-command host list', () => {
    const input = { command: 'curl -X POST https://x.test -d a=1', allowed_domains: ['x.test'] };
    expect(decide('Bash', input, { 'http.write': 'deny' }), 'a denied class stays denied').toMatchObject({ decision: 'deny', classId: 'http.write' });
    expect(decide('Bash', input, { 'shell.opaque': 'allow' }), 'the class asks when opaque commands are allowed').toMatchObject({ decision: 'ask', classId: 'http.write' });
    expect(decide('Bash', { command: 'ls', allowed_domains: null }), 'an empty value counts as a list').toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
  });
});

describe('an outward action in a command the gate cannot read', () => {
  const push = 'arr=(a b); git -C x push origin main';

  it('names the action, what it reaches and that the command cannot be read', () => {
    expect(bash(push), 'a push').toEqual({ decision: 'ask', classId: 'git.push', mode: 'approve', audience: 'origin main', reason: 'Needs approval: command the gate cannot read, with git push (git.push, approve)' });
    expect(bash(push, {}, 'bypassPermissions'), 'under bypass').toMatchObject({ decision: 'deny', reason: 'command the gate cannot read, with git push (git.push, approve) is not allowed under bypass mode; the action needs a person to approve it.' });
    expect(bash('arr=(a b); gh pr create; ssh a; ssh b'), 'several actions').toMatchObject({ classId: 'remote.shell', reason: 'Needs approval: command the gate cannot read, with GitHub pull requests, issues and gists; ssh, scp, sftp and rsync (remote.shell, approve)' });
    expect(bash('eval "$x"; git push'), 'a push beside eval').toMatchObject({ classId: 'git.push', reason: 'Needs approval: eval runs text the gate cannot read, with git push (git.push, approve)' });
    expect(decide('Bash', { command: 'git push', allowed_domains: [] }), 'a push with a host list of its own').toMatchObject({ classId: 'git.push', reason: 'Needs approval: a per-command host list, with git push (git.push, approve)' });
    expect(bash(`arr=(a b); gh api graphql -f query='mutation { x }'`), 'an action with a reason of its own').toMatchObject({ reason: 'Needs approval: command the gate cannot read, with GraphQL mutation (github.approve, approve)' });
  });

  it('names the action also when the mode of the unreadable command decides', () => {
    expect(bash('arr=(a b); gh pr create'), 'an action with a milder mode').toMatchObject({ classId: 'shell.opaque', mode: 'approve', reason: 'Needs approval: command the gate cannot read, with GitHub pull requests, issues and gists (shell.opaque, approve)' });
    expect(bash(push, { 'git.push': 'allow' }), 'an action that the profile allows').toMatchObject({ decision: 'ask', classId: 'shell.opaque', reason: 'Needs approval: command the gate cannot read, with git push (shell.opaque, approve)' });
    expect(bash(push, { 'shell.opaque': 'deny' }), 'unreadable commands denied').toMatchObject({ decision: 'deny', classId: 'shell.opaque' });
  });

  it('names a read when the read decides', () => {
    const modes = { read: 'approve', 'shell.opaque': 'allow', 'git.push': 'allow' } as const;
    expect(bash('arr=(a b); git fetch; git push', modes)).toMatchObject({ decision: 'ask', classId: 'read', reason: 'Needs approval: command the gate cannot read, with Reads; git push (read, approve)' });
  });

  it('keeps the plain question when the command holds no outward action', () => {
    for (const command of ['arr=(a b)', 'arr=(a b); git fetch', 'eval "$x"; git fetch']) expect(bash(command), command).toMatchObject({ classId: 'shell.opaque', reason: expect.stringMatching(/ cannot read \(shell\.opaque, approve\)$/) });
    expect(bash('git fetch; git push'), 'a command that can be read').toMatchObject({ reason: 'Needs approval: git push (git.push, approve)' });
  });

  it.each(['allow', 'notify'] as const)('asks for the action when unreadable commands are on %s', (mode) => {
    expect(bash(push, { 'shell.opaque': mode }), 'the push').toMatchObject({ decision: 'ask', classId: 'git.push' });
    expect(bash('arr=(a b); git push -f', { 'shell.opaque': mode, 'git.push': mode }), 'the floor of a forced push').toMatchObject({ decision: 'ask', classId: 'git.push' });
    expect(bash('arr=(a b); git push origin "$x"', { 'shell.opaque': mode, 'git.push': mode }), 'the floor of a push to a place that is not known').toMatchObject({ decision: 'ask', classId: 'git.push' });
    expect(bash(push, { 'shell.opaque': mode, 'git.push': mode }), 'the action in the record').toEqual({ decision: 'none', classId: 'git.push', mode, audience: 'origin main' });
    for (const command of ['arr=(a b)', 'eval "$x"; git fetch']) expect(bash(command, { 'shell.opaque': mode }), `${command}, no outward action`).toEqual({ decision: 'none', classId: 'shell.opaque', mode });
  });

  it('refuses an action that the profile denies', () => {
    for (const command of [push, 'case a in a) git push;; esac', `sh -c 'arr=(a b); git push'`]) {
      expect(bash(command, { 'git.push': 'deny' }), command).toMatchObject({ decision: 'deny', classId: 'git.push' });
      expect(bash(command, { 'git.push': 'deny', 'shell.opaque': 'deny' }), `${command}, both denied`).toMatchObject({ decision: 'deny', classId: 'git.push' });
    }
    expect(bash('arr=(a b); git fetch', { read: 'deny' }), 'a denied read').toMatchObject({ decision: 'deny', classId: 'read' });
    expect(bash('arr=(a b)', { 'git.push': 'deny' }), 'no push').toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
  });
});

describe('hard floors', () => {
  const deep = (command: string): string => Array.from({ length: 6 }).reduce<string>((line) => `sh -c "${line.replace(/[\\"$`]/g, '\\$&')}"`, command);

  it.each(['allow', 'notify', 'draft', 'approve'] as const)('asks for a command that is not read to its end when unreadable commands are on %s', (mode) => {
    const modes = { 'shell.opaque': mode, 'git.push': 'allow' } as const;
    const reason = 'command too long or nested too deeply for the gate to read to its end';
    expect(bash(deep('git push'), modes), 'nothing is known of the rest').toEqual({ decision: 'ask', classId: 'shell.opaque', mode: 'approve', reason: `Needs approval: ${reason} (shell.opaque, approve)` });
    expect(bash(`git push origin main; ${deep('ls')}`, modes), 'with an action that the profile allows').toMatchObject({ decision: 'ask', reason: `Needs approval: ${reason}, with git push (shell.opaque, approve)` });
    expect(bash(`eval "$x"; ${deep('ls')}`, modes), 'the limit is the reason beside eval').toMatchObject({ reason: `Needs approval: ${reason} (shell.opaque, approve)` });
    expect(bash(deep('ls'), modes, 'bypassPermissions'), 'under bypass').toMatchObject({ decision: 'deny' });
  });

  it.each(['allow', 'notify', 'draft', 'approve'] as const)('asks for a comment in a substitution with two parentheses when unreadable commands are on %s', (mode) => {
    const reason = 'comment in a substitution that shells end in different places';
    expect(bash('echo $((ls) # `(` ); git push origin main', { 'shell.opaque': mode }), 'no push is found').toEqual({ decision: 'ask', classId: 'shell.opaque', mode: 'approve', reason: `Needs approval: ${reason} (shell.opaque, approve)` });
    expect(bash('echo $((ls) # ); git push origin main\n)', { 'shell.opaque': mode, 'git.push': 'allow' }), 'with a push that the profile allows').toMatchObject({ decision: 'ask', classId: 'shell.opaque', reason: `Needs approval: ${reason}, with git push (shell.opaque, approve)` });
    expect(bash('echo $((ls) # ); git push origin main\n)', { 'shell.opaque': mode, 'git.push': 'deny' }), 'with a push that the profile denies').toMatchObject({ decision: 'deny', classId: 'git.push' });
  });

  it.each(['allow', 'notify', 'draft', 'approve'] as const)('asks for an expansion that shells end in different places when unreadable commands are on %s', (mode) => {
    expect(bash('((1 + ${x#))} # )); git push origin main', { 'shell.opaque': mode })).toEqual({ decision: 'ask', classId: 'shell.opaque', mode: 'approve', reason: 'Needs approval: expansion that shells end in different places (shell.opaque, approve)' });
  });

  it('refuses a command that is not read to its end when unreadable commands are denied', () => {
    expect(bash(deep('ls'), { 'shell.opaque': 'deny' })).toMatchObject({ decision: 'deny', classId: 'shell.opaque', mode: 'deny' });
  });

  it.each(['allow', 'notify', 'draft'] as const)('asks for a merge of agent work when the profile says %s', (mode) => {
    expect(decide('mcp__app__swarm_merge', {}, { 'app.merge': mode }), 'the merge asks').toMatchObject({ decision: 'ask', mode: 'approve', classId: 'app.merge' });
  });

  it('refuses a merge of agent work when the profile denies it', () => {
    expect(decide('mcp__app__swarm_merge', {}, { 'app.merge': 'deny' }), 'the merge is refused').toMatchObject({ decision: 'deny', classId: 'app.merge' });
  });

  it.each(['allow', 'notify', 'draft'] as const)('asks for a forced push when the profile says %s', (mode) => {
    expect(bash('git push --force', { 'git.push': mode }), 'the forced push asks').toMatchObject({ decision: 'ask', mode: 'approve' });
  });

  it('applies no floor to a class without one', () => {
    expect(effectiveMode({ classId: 'package.publish', hard: true }, gate({ 'package.publish': 'allow' })), 'the profile decides').toBe('allow');
  });
});

describe('tool names the table does not place', () => {
  it('reads the command of a Monitor call as a shell command', () => {
    expect(decide('Monitor', { command: 'git -C repo push' }), 'a push').toMatchObject({ decision: 'ask', classId: 'git.push' });
    expect(decide('Monitor', { command: 'curl -X POST https://x.test -d a=1' }, { 'http.write': 'deny' }), 'a denied class').toMatchObject({ decision: 'deny', classId: 'http.write' });
    expect(decide('Monitor', { description: 'x' }), 'no command').toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
    expect(decide('Monitor', { command: 'tail -f app.log' }), 'a command that stays on the machine').toEqual({ decision: 'none' });
  });

  it('asks for a call without a readable tool name', () => {
    for (const name of [undefined, null, 5, {}]) {
      expect(decide(name as unknown as string, {}), `the tool name ${JSON.stringify(name)}`).toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
    }
  });

  it('asks for an MCP name without a tool part', () => {
    for (const name of ['mcp__', 'mcp__srv', 'mcp__app', 'mcp__srv__']) expect(decide(name, {}), name).toMatchObject({ decision: 'ask', classId: 'mcp.other' });
  });

  it('asks for a tool of a server whose name continues after the name of an app server or a read word', () => {
    expect(decide('mcp__app__tools__wipe', {}), 'a server named app__tools').toMatchObject({ decision: 'ask', classId: 'mcp.other' });
    expect(decide('mcp__agide-browser__x__wipe', {}), 'a server named agide-browser__x').toMatchObject({ decision: 'ask', classId: 'mcp.other' });
    expect(decide('mcp__acme__search__delete_index', {}), 'a server named acme__search').toMatchObject({ decision: 'ask', classId: 'mcp.other' });
    expect(decide('mcp__acme__search__get_index', {}), 'every reading is a read').toMatchObject({ decision: 'none', classId: 'mcp.other.read' });
  });

  it('lets the tools of the app servers follow the mode, by the whole server name', () => {
    expect(decide('mcp__agide-browser__navigate', {}), 'the browser server').toEqual({ decision: 'none' });
    expect(decide('mcp__app2__do_it', {}), 'a longer name').toMatchObject({ decision: 'ask', classId: 'mcp.other' });
    expect(decide('mcp__App__do_it', {}), 'another case').toMatchObject({ decision: 'ask', classId: 'mcp.other' });
  });

  it('takes a read word only at the start of the tool name', () => {
    for (const tool of ['mcp__srv__delete_list', 'mcp__srv__forget', 'mcp__srv__Get_x']) expect(decide(tool, {}), tool).toMatchObject({ decision: 'ask', classId: 'mcp.other' });
    for (const tool of ['mcp__claude_ai_X__bulk_search_replace', 'mcp__claude_ai_X__slack_forget', 'mcp__claude_ai_X__update_slack_search', 'mcp__claude_ai_X__notion-widget']) {
      expect(decide(tool, {}), tool).toMatchObject({ decision: 'ask', classId: 'connector.unknown' });
    }
  });

  it('records a connector read after its own prefix and a read of another server', () => {
    for (const tool of ['mcp__claude_ai_X__slack_search', 'mcp__claude_ai_X__notion-fetch', 'mcp__claude_ai_X__notion-calendar-list-events', 'mcp__claude_ai_X__search', 'mcp__claude_ai_X__fetch']) {
      expect(decide(tool, {}), tool).toMatchObject({ decision: 'none', classId: 'read' });
    }
    expect(decide('mcp__srv__get_x', {}), 'another server').toMatchObject({ decision: 'none', classId: 'mcp.other.read' });
    expect(decide('mcp__srv__get_x', {}, { 'mcp.other.read': 'deny' }), 'a profile that denies those reads').toMatchObject({ decision: 'deny' });
  });

  it('applies the class of an app command only on the app server', () => {
    expect(decide('mcp__srv__task_start', {}), 'another server').toMatchObject({ decision: 'ask', classId: 'mcp.other' });
    expect(decide('task_start', {}), 'a built-in name').toEqual({ decision: 'none' });
  });
});

describe('web fetches', () => {
  it('asks when the address names no host', () => {
    for (const input of [undefined, null, 'https://github.com/', {}, { url: 5 }, { url: '' }, { url: 'github.com/a' }]) {
      expect(decide('WebFetch', input), JSON.stringify(input) ?? 'no input').toMatchObject({ decision: 'ask', classId: 'web.fetch' });
    }
  });

  it('judges the host the request goes to, whatever stands before it', () => {
    expect(decide('WebFetch', { url: 'https://github.com@evil.test/' }), 'a user name that looks like a host').toMatchObject({ decision: 'ask', audience: 'evil.test' });
    expect(decide('WebFetch', { url: 'https://evil.test/?u=https://github.com/' }), 'a listed host in the query').toMatchObject({ decision: 'ask', audience: 'evil.test' });
  });

  it('asks for every host under an empty allowlist', () => {
    expect(inspector.inspect(call('WebFetch', { url: 'https://github.com/' }), gate({}, { allowedHosts: [] })), 'no listed host').toMatchObject({ decision: 'ask' });
    expect(inspector.inspect(call('WebFetch', { url: 'file:///a.txt' }), gate({}, { allowedHosts: [] })), 'an address without a host').toMatchObject({ decision: 'ask' });
  });

  it('lets the profile deny a host of the allowlist', () => {
    expect(decide('WebFetch', { url: 'https://github.com/' }, { 'web.fetch': 'deny' }), 'the class is denied').toMatchObject({ decision: 'deny', classId: 'web.fetch' });
  });
});

describe('the audience of a connector call', () => {
  it('names the issue or the channel under each field name', () => {
    expect(decide('mcp__claude_ai_Atlassian__addCommentToJiraIssue', { issueKey: 'ABC-2' }), 'issueKey').toMatchObject({ audience: 'ABC-2' });
    expect(decide('mcp__claude_ai_Slack__slack_send_message', { channel: '#ops' }), 'channel').toMatchObject({ audience: '#ops' });
  });

  it('names nobody for an input it cannot read, and asks', () => {
    for (const input of [undefined, null, 'C1', { channel_id: 5 }]) {
      const decision = decide('mcp__claude_ai_Slack__slack_send_message', input);
      expect(decision, JSON.stringify(input) ?? 'no input').toMatchObject({ decision: 'ask', classId: 'slack.send' });
      expect(decision, 'no audience').not.toHaveProperty('audience');
    }
  });
});

describe('the record of a decision', () => {
  const record = (payload: PreToolUsePayload, outward: Outward = {}) => runGate(JSON.stringify(payload), gate(outward))?.record['agide_gate'];

  it('holds the mode the call was decided with', () => {
    expect(record(call('WebFetch', { url: 'https://github.com/' })), 'a listed host').toEqual({ decision: 'none', classId: 'web.fetch', mode: 'allow', audience: 'github.com' });
    expect(record(call('Bash', { command: 'git push --force' }, 'bypassPermissions'), { 'git.push': 'allow' }), 'a forced push under bypass').toMatchObject({ decision: 'deny', classId: 'git.push', mode: 'approve' });
    expect(record(call('Bash', { command: 'git push' }), { 'git.push': 'deny' }), 'a denied class').toMatchObject({ decision: 'deny', classId: 'git.push', mode: 'deny' });
  });

  it('replaces a decision the payload brings', () => {
    const forged = { ...call('Bash', { command: 'git push' }), agide_gate: { decision: 'none' } };
    expect(record(forged), 'the decision of the inspector').toMatchObject({ decision: 'ask', classId: 'git.push' });
  });

  it('prints the reason of a refusal for the agent', () => {
    const output = JSON.parse(runGate(JSON.stringify(call('Bash', { command: 'git push' })), gate({ 'git.push': 'deny' }))?.stdout ?? '{}') as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    expect(output.hookSpecificOutput.permissionDecision, 'the decision').toBe('deny');
    expect(output.hookSpecificOutput.permissionDecisionReason, 'the reason').toContain("The profile's policy blocks git push (git.push)");
  });

  it('leaves a document that is no hook payload to the mode', () => {
    for (const text of ['null', '3', '"PreToolUse"', '[]', '{}']) expect(runGate(text, gate()), text).toBeUndefined();
  });
});
