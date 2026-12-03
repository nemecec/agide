import { describe, expect, it } from 'vitest';
import { agentMessage, snapshotRecord, threadRecord, userMessage } from './reviewFixtures';
import { isAnchorSnapshot, lastAgentReply, lastDraft, neverSent, snapshotRows, symbolText } from './threadModel';

describe('the messages of a thread', () => {
  it('finds the draft of the user at the end of the thread, and none before a reply or after a send', () => {
    const draft = userMessage();
    expect(lastDraft({ messages: [draft] }), 'a lone draft').toBe(draft);
    expect(lastDraft({ messages: [draft, agentMessage()] }), 'an agent reply came after').toBeUndefined();
    expect(lastDraft({ messages: [userMessage({ state: 'sent', sentIn: 'd1' })] }), 'a sent message').toBeUndefined();
    expect(lastDraft({ messages: [] }), 'no message').toBeUndefined();
  });

  it('knows a thread that was never sent, and the last reply of the agent', () => {
    expect([neverSent(threadRecord()), neverSent(threadRecord({ state: 'sent' }))], 'a draft thread and a sent one').toEqual([true, false]);
    const reply = agentMessage();
    expect([lastAgentReply({ messages: [userMessage({ state: 'sent', sentIn: 'd1' }), reply] }), lastAgentReply({ messages: [reply, userMessage()] })], 'the reply when last, none when the user wrote after it').toEqual([reply, undefined]);
  });
});

describe('the context', () => {
  it('writes one row per line with the selected lines marked and the numbers aligned', () => {
    const rows = snapshotRows(snapshotRecord({ lines: [{ number: 9, mark: ' ', text: 'a', selected: false }, { number: 10, mark: '-', text: 'b', selected: true }, { number: null, mark: '+', text: 'c', selected: false }] }));
    expect(rows.map((row) => row.text), 'marker, number, mark and text').toEqual(['   9   a', '> 10 - b', '     + c']);
    expect(rows.map((row) => row.selected), 'the selected flags').toEqual([false, true, false]);
  });

  it('escapes the text of the code and the name of the symbol', () => {
    expect(snapshotRows(snapshotRecord({ lines: [{ number: 1, mark: '+', text: 'a\u202Eb', selected: true }] }))[0]!.text, 'an override character shows as an escape').toContain('a\\u{202E}b');
    expect(symbolText({ name: 'f\u202Eg', kind: 'function', line: 1, how: 'lexical' }), 'name and how it was found').toBe('function f\\u{202E}g, found by a text rule');
  });

  it('says how each kind of symbol hit was found', () => {
    const how = (value: 'hunk_section' | 'language_server' | 'syntax_tree') => symbolText({ name: 'n', kind: 'class', line: 1, how: value });
    expect([how('hunk_section'), how('language_server'), how('syntax_tree')], 'one phrase each').toEqual(["class n, from the hunk's section line", 'class n, from the language server', 'class n, from the syntax tree']);
  });

  it('tells a snapshot with lines from one without', () => {
    expect([isAnchorSnapshot(snapshotRecord()), isAnchorSnapshot({ version: 1, context: 'none' })], 'lines, none').toEqual([true, false]);
  });
});
