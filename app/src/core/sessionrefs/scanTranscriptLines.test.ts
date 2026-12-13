import { expect, it, vi } from 'vitest';
import { endLines, holdEndLines, MESSAGE_LINES, offerLines, yieldLines } from '../coord/types';
import { askNoticeLine } from '../inbox/askTypes';
import { AGENT_TEXT_PREFIX } from '../session/agentText';
import { REFS_PER_SESSION } from '../import/types';
import { LINE_CAP, scanTranscriptBatch, scanTranscriptLines } from './scanTranscriptLines';

const short = 'Team/Repo#7';
const url = 'https://github.com/Team/Repo/pull/7';
const ticket = 'DEMO-' + 14;
const jiraUrl = 'https://desk.atlassian.net/browse/' + ticket;
const ctx = { firstSeenAt: '2026-01-01T00:00:00Z' };
const user = (content: unknown, isMeta = false) => JSON.stringify({ parentUuid: null, type: 'user', message: { role: 'user', content }, isMeta });
const assistant = (content: unknown[]) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content } });
const use = (name: string, input: unknown, id = 'tool-a') => assistant([{ type: 'tool_use', name, input, id }]);
const result = (content: unknown, id = 'tool-a', is_error = false) => user([{ type: 'tool_result', tool_use_id: id, content, is_error }]);
const link = JSON.stringify({ type: 'pr-link', prRepository: 'Team/Repo', prNumber: 7, prUrl: url });
const scan = (...lines: string[]) => scanTranscriptLines(lines, ctx);
const review = (lines: string[], taskStart = false) => scanTranscriptLines(lines, { ...ctx, taskStart }).map(l => [l.relation, l.inUserMessage]);

it('uses only the first line of a typed review request', () => {
  for (const prompt of ['Review ' + url, '/ReViEw ' + short]) {
    expect(review([user([{ type: 'text', text: prompt }])])).toEqual([['mentioned', true], ['review', false]]);
  }
  for (const prompt of ['Reviewing ' + short, 'Please review ' + short, 'Review this\n' + short]) {
    expect(review([user(prompt)])).toEqual([['mentioned', true]]);
  }
});

it('excludes tool results, meta prompts, agent text and the task launch prompt', () => {
  const prompt = 'Review ' + short;
  for (const line of [result(prompt), user(prompt, true), user(AGENT_TEXT_PREFIX + prompt)]) {
    expect(review([line])).toEqual([['mentioned', false]]);
  }
  expect(review([user(prompt)], true)).toEqual([['mentioned', false]]);
  expect(review([user('start'), user(prompt)], true)).toEqual([['mentioned', true], ['review', false]]);
  expect(review([result('tool'), user('meta', true), user(prompt)], true)).toEqual([['mentioned', false]]);
});

it('recognises each fixed notice with varying ids and preserves the first prompt', () => {
  for (const id of [short, 'Another/Project#8']) {
    for (const notice of [offerLines(id), endLines(id), yieldLines(id), holdEndLines(id)]) {
      expect(review([user(notice.noticeLine)])).toEqual([['mentioned', false]]);
    }
    expect(review([user(askNoticeLine(id))])).toEqual([['mentioned', false]]);
  }
  expect(review([user(MESSAGE_LINES.noticeLine), user('Review ' + short)], true)).toEqual([['mentioned', false]]);
  expect(review([user('I pasted ' + offerLines(short).noticeLine)])).toEqual([['mentioned', true]]);
});

it('requires a link record and an actual creation call in either order', () => {
  expect(scan(link)).toMatchObject([{ relation: 'mentioned', addedBy: 'pr_link' }]);
  for (const call of [use('Bash', { command: 'gh pr create --fill' }), use('mcp__github__create_pull_request', {})]) {
    for (const lines of [[call, link], [link, call]]) expect(scan(...lines)).toMatchObject([{ relation: 'created', addedBy: 'pr_link' }]);
    expect(scan(call, user(short)).some(l => l.relation === 'created')).toBe(false);
  }
  for (const command of ['echo "gh pr create"', 'gh pr view', "printf '; gh pr create'"]) {
    expect(scan(use('Bash', { command }), link)).toMatchObject([{ relation: 'mentioned' }]);
  }
});

it('indexes a pull request URL record under the transcript URL grammar', () => {
  const record = (prUrl: string) => JSON.stringify({ type: 'pr-link', prUrl });
  expect(scan(record(url))).toMatchObject([{ refKey: short.toLowerCase(), relation: 'mentioned' }]);
  for (const spelling of [url + '/', url.replace('github.com', 'GitHub.com'), url.replace('https:', 'HTTPS:')]) {
    expect(scan(record(spelling)), 'no label from ' + spelling).toEqual([]);
  }
});

it('counts plain Jira keys only in typed text or a Jira tool exchange and counts Jira URLs in other content', () => {
  expect(scan(user(ticket))).toMatchObject([{ refKey: ticket, inUserMessage: true }]);
  expect(scan(assistant([{ type: 'text', text: ticket }]), use('Read', { path: ticket }), result(ticket))).toEqual([]);
  expect(scan(result([{ type: 'text', text: jiraUrl }]))).toMatchObject([{ refKey: ticket, relation: 'mentioned', inUserMessage: false }]);
  for (const call of [use('mcp__atlassian__getJiraIssue', { issue: ticket }), use('Bash', { command: 'jira issue view ' + ticket })]) {
    expect(scan(call)).toMatchObject([{ refKey: ticket, relation: 'mentioned' }]);
  }
  for (const call of [use('mcp__atlassian__createJiraIssue', {}), use('Bash', { command: 'jira issue create' })]) {
    const response = call.includes('Bash') ? 'Created ' + ticket : { key: ticket };
    expect(scan(call, result(response)).filter(l => l.relation === 'created')).toMatchObject([{ refKey: ticket, addedBy: 'scan' }]);
    expect(scan(call, result(response, 'other'))).toEqual([]);
    expect(scan(call, result(response, 'tool-a', true)).some(l => l.relation === 'created')).toBe(false);
  }
  expect(scan(use('mcp__atlassian__getJiraIssue', {}), result(ticket))).toMatchObject([{ refKey: ticket, relation: 'mentioned' }]);
  expect(scan(use('mcp__atlassian__createJiraIssue', { text: ticket }))).toMatchObject([{ relation: 'mentioned' }]);
  expect(scan(use('Bash', { command: 'echo jira issue create' }), result(ticket))).toEqual([]);
});

it('skips unrelated and oversized records before decoding JSON', () => {
  const lines = [JSON.stringify({ type: 'attachment', text: short }), user('x'.repeat(LINE_CAP) + short)];
  const parse = vi.spyOn(JSON, 'parse');
  try {
    expect(scan(...lines)).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
  } finally { parse.mockRestore(); }
  expect(scan('{', 'null', user(short))).toMatchObject([{ refKey: short.toLowerCase() }]);
});

it('keeps the first scan rows and merges later evidence for a stored reference', () => {
  const lines = Array.from({ length: REFS_PER_SESSION + 2 }, (_, n) => user('TEST-' + n));
  const rows = scan(...lines);
  expect(rows.map(l => l.refKey)).toEqual(lines.slice(0, REFS_PER_SESSION).map((_, n) => 'TEST-' + n));
  expect(scan(user(short), link)).toMatchObject([{ addedBy: 'pr_link', inUserMessage: true }]);
});

it('rejects mixed tool-result records as evidence of user authorship', () => {
  expect(review([user([{ type: 'text', text: 'Review ' + short }, { type: 'tool_result', content: 'done' }])]))
    .toEqual([['mentioned', false]]);
});

it('checks the top-level type when a nested record resembles a message', () => {
  const unrelated = JSON.stringify({ payload: { type: 'user' }, type: 'attachment', text: short });
  const parse = vi.spyOn(JSON, 'parse');
  try {
    expect(scan(unrelated)).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
  } finally { parse.mockRestore(); }
});

it('uses the project setting in typed text, tool results and URLs', () => {
  expect(scanTranscriptLines([user(ticket), result(jiraUrl)], { ...ctx, projectKeys: ['OTHER'] })).toEqual([]);
});

it('counts review evidence on the first line before references in the rest of the prompt', () => {
  const later = Array.from({ length: REFS_PER_SESSION }, (_, n) => 'TEST-' + n).join(' ');
  const rows = scan(user('Review ' + short + '\n' + later));
  expect(rows.slice(0, 2).map(row => row.relation)).toEqual(['mentioned', 'review']);
  expect(rows.at(-1)?.refKey).toBe('TEST-' + (REFS_PER_SESSION - 3));
});

it('reads references used as keys in structured Jira input and results', () => {
  const data = { [ticket]: 'open' };
  const lookup = use('mcp__jira__get_issue', {});
  expect(scan(lookup, result(data))).toMatchObject([{ refKey: ticket, relation: 'mentioned' }]);
  expect(scan(use('Read', {}), result(data))).toEqual([]);
});

it('does not classify a tool from a different service by an incidental substring of its name', () => {
  expect(scan(use('mcp__other__scanFujiraFiles', {}), result(ticket))).toEqual([]);
});

it('ends a review instruction at a carriage return', () => {
  expect(review([user('Review this\r' + short)]), 'the second line is a mention').toEqual([['mentioned', true]]);
});

it('applies transcript project and noise filters to a created issue', () => {
  for (const [prefix, projectKeys] of [['RFC', []], ['OTHER', ['APP']]] as const) {
    const lines = [use('createJiraIssue', {}), result({ key: prefix + '-42' })];
    expect(scanTranscriptLines(lines, { ...ctx, projectKeys })).toEqual([]);
  }
});

it('attributes Jira creation to the issue identified by the result', () => {
  const parent = 'PARENT-' + 2;
  const call = use('createJiraIssue', {});
  const command = use('Bash', { command: 'jira issue create && jira issue view ' + parent });
  const created = (lines: string[]) => scan(...lines).filter(row => row.relation === 'created').map(row => row.refKey);
  const fields = { parent: { key: parent } };
  const success = user([{ type: 'tool_result', tool_use_id: 'tool-a', content: { key: ticket, fields } }]);
  expect(created([call, success]), 'only the response key is created when the error flag is absent').toEqual([ticket]);
  expect(created([call, result({ fields })]), 'a parent alone cannot identify the created issue').toEqual([]);
  for (const output of ['Created ' + ticket, jiraUrl]) {
    const lines = [command, result(output + '\n' + parent + '  Open')];
    expect(created(lines), 'only the issue in the creation output is created').toEqual([ticket]);
    expect(scan(...lines), 'the viewed issue is mentioned').toContainEqual(expect.objectContaining({ refKey: parent, relation: 'mentioned' }));
  }
});

it('admits a corroborated creation after scan mentions fill the index', () => {
  const mentions = Array.from({ length: REFS_PER_SESSION }, (_, n) => 'OTHER-' + n).join(' ');
  const rows = scan(user(mentions), use('Bash', { command: 'gh pr create' }), link);
  expect(rows.at(-1), 'the creation displaces the latest scan mention').toMatchObject({ relation: 'created', addedBy: 'pr_link' });
});

it('uses the created issue URL after a Jira command acknowledgement', () => {
  const parent = 'PARENT-' + 2;
  const output = 'Issue created successfully: ' + jiraUrl + '\nViewed https://desk.atlassian.net/browse/' + parent;
  const labels = scan(use('Bash', { command: 'jira issue create && jira issue view ' + parent }), result(output));
  expect(labels.filter(row => row.relation === 'created').map(row => row.refKey), 'only the first creation URL identifies the issue').toEqual([ticket]);
});

it('requires a key field in a structured Jira create response', () => {
  const call = use('createJiraIssue', {});
  for (const response of [ticket, 'Created ' + ticket, { fields: { parent: { key: ticket } } }]) {
    expect(scan(call, result(response)).map(row => row.relation), 'a reference outside the response key is a mention').toEqual(['mentioned']);
  }
  const wrapped = [{ type: 'text', text: JSON.stringify({ key: ticket, parent: { key: 'PARENT-' + 2 } }) }];
  expect(scan(call, result(wrapped)).filter(row => row.relation === 'created').map(row => row.refKey), 'the tool text block carries the response object').toEqual([ticket]);
});

it('protects the identified Jira creation and reports exhausted capacity to pure scans', () => {
  const calls = Array.from({ length: 2 * REFS_PER_SESSION + 1 }, (_, n) =>
    JSON.stringify({ type: 'pr-link', prRepository: 'team/repo', prNumber: n }));
  const outcome = scanTranscriptBatch(calls, ctx);
  expect(outcome.status, 'the pure scanner exposes the hard ceiling').toBe('capacity');
  expect(outcome.labels, 'the hard ceiling bounds pure scans').toHaveLength(2 * REFS_PER_SESSION);
  const mentions = Array.from({ length: REFS_PER_SESSION }, (_, n) => 'OTHER-' + n).join(' ');
  const labels = scan(user(mentions), use('createJiraIssue', {}), result({ key: ticket }), link);
  expect(labels, 'a later link preserves the corroborated Jira creation').toContainEqual(expect.objectContaining({ refKey: ticket, relation: 'created' }));
});

it('requires creation output from a compound Jira command', () => {
  const call = use('Bash', { command: 'jira issue create && jira issue view ' + ticket });
  expect(scan(call, result({ key: ticket })).map(row => row.relation), 'a viewed issue object supplies no creation output').toEqual(['mentioned']);
});
