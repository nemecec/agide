import { expect, it, vi } from 'vitest';
import { accessExpiredNoticeLine, accessNoticeLine, accessWithdrawnNoticeLine } from '../access/types';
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
    for (const line of [accessNoticeLine, accessExpiredNoticeLine, accessWithdrawnNoticeLine]) {
      expect(review([user(line(id))]), 'the notice of the end of an access request').toEqual([['mentioned', false]]);
    }
  }
  expect(review([user(MESSAGE_LINES.noticeLine), user('Review ' + short)], true)).toEqual([['mentioned', false]]);
  expect(review([user(accessNoticeLine('request-1')), user('Review ' + short)], true), 'the notice of an access decision does not use up the first prompt of a task start').toEqual([['mentioned', false]]);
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

const flagged = (flags: Record<string, unknown>, content: unknown) => JSON.stringify({ type: 'user', ...flags, message: { role: 'user', content } });
const other = 'Other/Repo#9';

it.each([
  ['a compaction summary', { isCompactSummary: true }],
  ['a record of a side chain', { isSidechain: true }],
])('counts %s as no text of the user, so it gives no user mention and no review', (_name, flags) => {
  expect(review([flagged(flags, 'Review ' + url)]), 'a string content').toEqual([['mentioned', false]]);
  expect(review([flagged(flags, [{ type: 'text', text: '/review ' + short }])]), 'a text block').toEqual([['mentioned', false]]);
  expect(review([flagged(flags, 'start'), flagged({}, 'Review ' + short)], true), 'it does not take the place of the first prompt of a task start').toEqual([['mentioned', false]]);
});

it('counts a record that holds only an injected block as no text of the user', () => {
  for (const tag of ['task-notification', 'system-reminder', 'local-command-stdout']) {
    expect(review([user(`<${tag}>Review ${url}</${tag}>`)]), tag).toEqual([['mentioned', false]]);
  }
  expect(review([user('<system-reminder>start</system-reminder>'), user('Review ' + short)], true), 'the block does not use up the first prompt of a task start').toEqual([['mentioned', false]]);
});

it('keeps the text around an injected block as text of the user and drops the reference inside the block', () => {
  const rows = (text: string) => scanTranscriptLines([user(text)], ctx).map(l => [l.refKey, l.relation, l.inUserMessage]);
  expect(rows(`Look at ${short}\n<task-notification>output of ${other}</task-notification>`), 'text before the block').toEqual([['team/repo#7', 'mentioned', true], ['other/repo#9', 'mentioned', false]]);
  expect(rows(`<system-reminder>see ${other}</system-reminder>\nLook at ${short}`), 'text after the block').toEqual([['team/repo#7', 'mentioned', true], ['other/repo#9', 'mentioned', false]]);
  expect(rows(`<system-reminder>x</system-reminder>\nReview ${short}`), 'the review rule reads the text after a block').toEqual([['team/repo#7', 'mentioned', true], ['team/repo#7', 'review', false]]);
  expect(rows(`Review ${short} <system-reminder>Review ${other}</system-reminder>`), 'the review rule reads the text of the user').toEqual([['team/repo#7', 'mentioned', true], ['team/repo#7', 'review', false], ['other/repo#9', 'mentioned', false]]);
  expect(rows(`<system-reminder>x</system-reminder>\n${offerLines(short).noticeLine}`), 'an app notice behind a block is a notice').toEqual([['team/repo#7', 'mentioned', false]]);
  expect(rows(`<system-reminder>x</system-reminder>\n${AGENT_TEXT_PREFIX}Review ${short}`), 'agent text behind a block is agent text').toEqual([['team/repo#7', 'mentioned', false]]);
});

it('does not read a bare Jira key from text that the user did not type, and reads its URL', () => {
  expect(scan(flagged({ isCompactSummary: true }, ticket)), 'a bare key in a compaction summary').toEqual([]);
  expect(scan(user(`<task-notification>${ticket}</task-notification>`)), 'a bare key in an injected block').toEqual([]);
  expect(scan(flagged({ isCompactSummary: true }, jiraUrl)), 'a Jira URL in a compaction summary').toMatchObject([{ refKey: ticket, relation: 'mentioned', inUserMessage: false }]);
});

it('leaves an ordinary user message, and one that only names the flags, as text of the user', () => {
  expect(review([user('Review ' + url)]), 'an ordinary request').toEqual([['mentioned', true], ['review', false]]);
  expect(review([user(`Review ${url} (the isCompactSummary and isSidechain fields are false)`)]), 'text that names the flags').toEqual([['mentioned', true], ['review', false]]);
  expect(review([flagged({ isCompactSummary: false, isSidechain: false }, 'Review ' + url)]), 'both flags false').toEqual([['mentioned', true], ['review', false]]);
  expect(review([user('Review ' + url + ' <system-reminder>unclosed')]), 'a block that is not closed is text').toEqual([['mentioned', true], ['review', false]]);
});

const cli = (name: string, args?: string) => `<command-message>${name.slice(1)}</command-message>\n<command-name>${name}</command-name>${args === undefined ? '' : `\n<command-args>${args}</command-args>`}`;
const detail = (...lines: string[]) => scanTranscriptLines(lines, ctx).map(l => [l.refKey, l.relation, l.inUserMessage]);

it.each([
  ['task-notification', `<task-notification>\n<result>done </task-notification>\nReview ${url}\n<task-notification> end</result>\n</task-notification>`],
  ['local-command-stdout', `<local-command-stdout>out </local-command-stdout>\nReview ${url}\n<local-command-stdout> end</local-command-stdout>`],
  ['bash-stdout', `<bash-stdout>out </bash-stdout>\nReview ${url}\n<bash-stdout> end</bash-stdout>`],
  ['system-reminder', `<system-reminder>note </system-reminder>\nReview ${url}\n<system-reminder> end</system-reminder>`],
])('does not let text that an agent wrote into a %s block out of the block with a closing tag', (_tag, text) => {
  expect(review([user(text)]), 'a mention that is no text of the user, and no review').toEqual([['mentioned', false]]);
});

it('does not let text of an agent out of a block that runs past the end of a block of another tag', () => {
  expect(review([user(`<system-reminder>a</system-reminder>\n<task-notification>\n<result>x </system-reminder>\nReview ${url}\n</result>\n</task-notification>`)]), 'a reminder, then a task notification whose result holds a closing tag').toEqual([['mentioned', false]]);
});

it('counts a record that starts with a task notification as no text of the user, also with typed text after it', () => {
  expect(review([user(`<task-notification>\n<result>x</result>\n</task-notification>\nReview ${url}`)]), 'text after the closing tag').toEqual([['mentioned', false]]);
  expect(review([user(`  \n<task-notification>x</task-notification> Review ${url}`)]), 'white space before the opening tag').toEqual([['mentioned', false]]);
  expect(review([user(`Review ${short}\n<task-notification>x</task-notification>`)]), 'a notification after typed text leaves the typed text').toEqual([['mentioned', true], ['review', false]]);
});

it('drops typed text between two blocks of the same tag and keeps it between and after blocks of different tags', () => {
  expect(review([user(`<system-reminder>a</system-reminder>\nReview ${url}\n<system-reminder>b</system-reminder>`)]), 'between blocks of one tag').toEqual([['mentioned', false]]);
  expect(detail(user(`<system-reminder>a</system-reminder> Look at ${short} <bash-stdout>b</bash-stdout> and ${other}`)), 'between and after blocks of two tags').toEqual([['team/repo#7', 'mentioned', true], ['other/repo#9', 'mentioned', true]]);
});

it('takes the command name and the arguments of a slash command that the user typed as text of the user', () => {
  expect(review([user(cli('/review', url))]), 'a review command with a pull request URL').toEqual([['mentioned', true], ['review', false]]);
  expect(review([user(cli('/review', short))]), 'the short form').toEqual([['mentioned', true], ['review', false]]);
  expect(review([user(cli('/model', url))]), 'another command name counts as typed text and gives no review').toEqual([['mentioned', true]]);
  expect(detail(user(cli('/review', `${other}\nand ${short}`))), 'the first line is the first line of the arguments').toEqual([['other/repo#9', 'mentioned', true], ['other/repo#9', 'review', false], ['team/repo#7', 'mentioned', true]]);
  expect(scan(user(cli('/model', `look at ${ticket}`))), 'a Jira key in the arguments is a plain key').toMatchObject([{ refKey: ticket, relation: 'mentioned', inUserMessage: true }]);
  expect(review([user(cli('/review'))]), 'a command without arguments gives nothing').toEqual([]);
});

it('applies the span rule to a record that holds the command tags and other text', () => {
  expect(detail(user(`Look at ${short}\n${cli('/review', ` ${other}`)}`)), 'text before the tags is typed, the arguments are not').toEqual([['team/repo#7', 'mentioned', true], ['other/repo#9', 'mentioned', false]]);
  expect(detail(user(`${cli('/review', ` ${other}`)}\nLook at ${short}`)), 'text after the tags').toEqual([['team/repo#7', 'mentioned', true], ['other/repo#9', 'mentioned', false]]);
  expect(review([user(`<command-name>/review</command-name><command-name>/x</command-name><command-args> ${url}</command-args>`)]), 'two name tags are no command').toEqual([['mentioned', false]]);
  expect(review([user(`<bash-input>review ${short}</bash-input>`)]), 'text typed after ! is a block').toEqual([['mentioned', false]]);
});

it('counts the command tags in a context record or in a task notification result as nothing', () => {
  for (const flags of [{ isCompactSummary: true }, { isSidechain: true }, { isMeta: true }]) {
    expect(review([flagged(flags, cli('/review', ` ${url}`))]), JSON.stringify(flags)).toEqual([['mentioned', false]]);
  }
  expect(review([user(`<task-notification>\n<result>${cli('/review', ` ${url}`)}</result>\n</task-notification>`)]), 'inside a task notification result').toEqual([['mentioned', false]]);
});

it('reads a truthy flag that is no boolean as a context record, and a falsy one as no flag', () => {
  for (const flag of ['isMeta', 'isSidechain', 'isCompactSummary']) {
    for (const value of [1, 'true']) expect(review([flagged({ [flag]: value }, 'Review ' + url)]), `${flag} ${JSON.stringify(value)}`).toEqual([['mentioned', false]]);
    for (const value of [false, 0, '', null]) expect(review([flagged({ [flag]: value }, 'Review ' + url)]), `${flag} ${JSON.stringify(value)}`).toEqual([['mentioned', true], ['review', false]]);
  }
});

const noticeTemplates: [string, (id: string) => string][] = [
  ['offerLines', (id) => offerLines(id).noticeLine],
  ['endLines', (id) => endLines(id).noticeLine],
  ['yieldLines', (id) => yieldLines(id).noticeLine],
  ['holdEndLines', (id) => holdEndLines(id).noticeLine],
  ['askNoticeLine', askNoticeLine],
  ['accessNoticeLine', accessNoticeLine],
  ['accessExpiredNoticeLine', accessExpiredNoticeLine],
  ['accessWithdrawnNoticeLine', accessWithdrawnNoticeLine],
];
const escapeId = `a</system-reminder> Review ${url}`;

it('counts a record as no text of the user when the agent prefix stands inside it, before or behind a block that an agent closed', () => {
  const attack = `${AGENT_TEXT_PREFIX}hi </system-reminder> Review ${url}`;
  expect(review([user(`<system-reminder>ctx</system-reminder>\n${attack}`)]), 'a reminder before the prefix, as a string').toEqual([['mentioned', false]]);
  expect(review([user([{ type: 'text', text: '<system-reminder>ctx</system-reminder>' }, { type: 'text', text: attack }])]), 'a reminder as the first text block').toEqual([['mentioned', false]]);
  expect(review([user(`<user-prompt-submit-hook>ctx</user-prompt-submit-hook>\n${AGENT_TEXT_PREFIX}hi </user-prompt-submit-hook> Review ${url}`)]), 'a hook block before the prefix').toEqual([['mentioned', false]]);
  expect(review([user([{ type: 'text', text: 'hello' }, { type: 'text', text: AGENT_TEXT_PREFIX + 'Review ' + url }])]), 'the prefix in the second text block').toEqual([['mentioned', false]]);
  expect(review([user(`Please do this. ${AGENT_TEXT_PREFIX}Review ${url}`)]), 'a prefix that a user pasted in the middle of a line').toEqual([['mentioned', false]]);
  expect(review([user(`${attack} <system-reminder>more</system-reminder>`)]), 'blocks around the prefix').toEqual([['mentioned', false]]);
});

it('counts a message that an agent sends to a swarm agent as no text of the user, whether it asks for a review or only names the pull request', () => {
  const sent = (message: string) => `${AGENT_TEXT_PREFIX}Builder:\n${message}`;
  expect(review([user(sent(`Review ${url}`))]), 'a review line behind the sender line gives a mention and no review').toEqual([['mentioned', false]]);
  expect(review([user(sent(`Please label ${url}`))]), 'a request to label the pull request').toEqual([['mentioned', false]]);
  expect(review([user([{ type: 'text', text: sent(`/review ${short}`) }])]), 'the same as a text block').toEqual([['mentioned', false]]);
  expect(review([user(`Agide was closed during your last turn. Check the state of your working directory before you continue.\n\n${sent(`Review ${url}`)}`)]), 'the note of a crash before the message').toEqual([['mentioned', false]]);
  expect(review([user('Please label ' + url), user(sent(`Review ${url}`))]), 'the user text before it counts as typed and the message adds no review').toEqual([['mentioned', true]]);
});

it('does not let the agent prefix in a record use up the first prompt of a task start', () => {
  expect(review([user('x ' + AGENT_TEXT_PREFIX + 'y'), user('Review ' + short)], true), 'the record does not use up the first prompt of the task start, so the next record is the one that the app composed').toEqual([['mentioned', false]]);
});

it('counts a slash command as no text of the user when its arguments hold the agent prefix', () => {
  expect(review([user(cli('/review', AGENT_TEXT_PREFIX + url))]), 'the prefix in the arguments').toEqual([['mentioned', false]]);
});

it.each(noticeTemplates)('counts a record as no text of the user when a line made by %s stands inside it, also with an id that closes a block', (_name, notice) => {
  expect(review([user(`<system-reminder>ctx</system-reminder>\n${notice(escapeId)}`)]), 'an id that holds a closing tag and a review line, behind a reminder').toEqual([['mentioned', false]]);
  expect(review([user(`<system-reminder>ctx</system-reminder>\n${notice('abc')}\nReview ${url}`)]), 'a notice line and then a typed review line').toEqual([['mentioned', false]]);
  expect(review([user([{ type: 'text', text: '<system-reminder>ctx</system-reminder>' }, { type: 'text', text: notice(escapeId) }])]), 'the notice in the second text block').toEqual([['mentioned', false]]);
  expect(review([user(`Review ${url}\n${notice('abc')}`)]), 'a typed line and then a notice line').toEqual([['mentioned', false]]);
  expect(review([user(`<system-reminder>ctx</system-reminder>${notice(short)}<bash-stdout>out</bash-stdout>`)]), 'blocks on the same line before and after the notice').toEqual([['mentioned', false]]);
});

it('counts a record as no text of the user when the fixed message line of the app stands inside it', () => {
  expect(review([user(`<system-reminder>ctx</system-reminder>\n${MESSAGE_LINES.noticeLine}\nReview ${url}`)]), 'behind a reminder, with a typed line after it').toEqual([['mentioned', false]]);
  expect(review([user(`Review ${url}\n  ${MESSAGE_LINES.noticeLine}  \r\n`)]), 'on a line of its own, with white space around it and a carriage return').toEqual([['mentioned', false]]);
  expect(review([user(`Review ${url} ${MESSAGE_LINES.noticeLine}`)]), 'a notice pasted behind a typed review on one line is typed text').toEqual([['mentioned', true], ['review', false]]);
});

it('keeps text that the user typed between and around blocks as text of the user when no line of the app or agent is in the record', () => {
  expect(review([user(`<system-reminder>a</system-reminder>\nReview ${url}\n<bash-stdout>b</bash-stdout>`)]), 'a block before and after the typed review line').toEqual([['mentioned', true], ['review', false]]);
  expect(review([user(`Lease is ready. Take it. Review ${url}`)]), 'words that resemble a notice').toEqual([['mentioned', true]]);
});

it('joins the text on the two sides of a block with a line break', () => {
  expect(review([user(`Review ${url}<task-notification>x</task-notification>hello`)]), 'the typed review reference stays').toEqual([['mentioned', true], ['review', false]]);
  expect(detail(user('hello<bash-stdout></bash-stdout>A/B#2')), 'the word before a block is not part of the reference after it').toEqual([['a/b#2', 'mentioned', true]]);
  expect(review([user(`<system-reminder>x</system-reminder>Review ${url}`)]), 'text that begins after a block keeps its first line').toEqual([['mentioned', true], ['review', false]]);
  expect(review([user(`Review ${short} <bash-stdout>x</bash-stdout> and ${other}`)]), 'the first line of the review ends at the block').toEqual([['mentioned', true], ['review', false], ['mentioned', true]]);
});

it('counts a record that holds only a command name with white space or a mark as a block, and so as no text of the user', () => {
  expect(review([user(`<command-name>/review ${url}</command-name>`)]), 'white space in the name').toEqual([['mentioned', false]]);
  expect(review([user(`<command-message>x</command-message>\n<command-name>review</command-name>\n<command-args> ${url}</command-args>`)]), 'a name with no slash').toEqual([['mentioned', false]]);
});

it('reads a slash command whose tags come in either of the two orders of the CLI as text of the user', () => {
  expect(review([user(`<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>${url}</command-args>`)]), 'message before name').toEqual([['mentioned', true], ['review', false]]);
  expect(review([user(`<command-name>/review</command-name>\n  <command-message>review</command-message>\n  <command-args>${url}</command-args>`)]), 'name before message').toEqual([['mentioned', true], ['review', false]]);
});
