import { spawn, execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { chooseEntries, entriesOfTranscriptLine, readSummaryInput } from './transcriptInput';
import { SUMMARY_INPUT_MAX_CHARS } from './types';

const root = mkdtempSync(join(tmpdir(), 'agide-summary-input-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const user = (text: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, ...extra });
const assistant = (blocks: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: blocks }, ...extra });
const text = (value: string) => ({ type: 'text', text: value });

let counter = 0;
function transcript(lines: readonly string[]): string {
  counter += 1;
  const dir = join(root, `t${counter}`);
  mkdirSync(dir);
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}

describe('entriesOfTranscriptLine', () => {
  it('reads a user prompt given as a string and an assistant answer given as blocks', () => {
    expect(entriesOfTranscriptLine(user('Fix the build')), 'user text').toEqual([{ role: 'user', text: 'Fix the build' }]);
    expect(entriesOfTranscriptLine(assistant([text('Done.')])), 'assistant text').toEqual([{ role: 'assistant', text: 'Done.' }]);
  });

  it('leaves out tool calls, tool results and thinking', () => {
    expect(entriesOfTranscriptLine(assistant([{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, { type: 'thinking', thinking: 'hmm' }])), 'assistant blocks that are not text').toEqual([]);
    expect(entriesOfTranscriptLine(user([{ type: 'tool_result', tool_use_id: 't', content: 'output' }])), 'a tool result').toEqual([]);
  });

  it('leaves out meta lines, side chains, compact summaries and lines of other types', () => {
    expect(entriesOfTranscriptLine(user('caveat', { isMeta: true })), 'a meta line').toEqual([]);
    expect(entriesOfTranscriptLine(user('sub agent', { isSidechain: true })), 'a side chain').toEqual([]);
    expect(entriesOfTranscriptLine(user('summary', { isCompactSummary: true })), 'a compact summary').toEqual([]);
    expect(entriesOfTranscriptLine(JSON.stringify({ type: 'system', message: { content: 'x' } })), 'a system line').toEqual([]);
    expect(entriesOfTranscriptLine('not json'), 'a line that is not JSON').toEqual([]);
    expect(entriesOfTranscriptLine('[1,2]'), 'JSON that is not an object').toEqual([]);
  });

  it('leaves out a line whose flag holds a truthy value that is not a boolean, and keeps one whose flag is falsy', () => {
    for (const flag of ['isMeta', 'isSidechain', 'isCompactSummary']) {
      for (const value of [1, 'true']) expect(entriesOfTranscriptLine(user('text', { [flag]: value })), `${flag} ${JSON.stringify(value)}`).toEqual([]);
      for (const value of [false, 0, '', null]) expect(entriesOfTranscriptLine(user('text', { [flag]: value })), `${flag} ${JSON.stringify(value)}`).toEqual([{ role: 'user', text: 'text' }]);
    }
  });

  it('leaves out the text of a block that holds a closing tag, and a user entry that starts with a task notification', () => {
    expect(entriesOfTranscriptLine(user('<bash-stdout>out </bash-stdout>\nwritten by an agent\n<bash-stdout> end</bash-stdout>')), 'a closing tag inside a block').toEqual([]);
    expect(entriesOfTranscriptLine(user('<task-notification>\n<result>done</result>\n</task-notification>\nand some text')), 'text after a task notification').toEqual([]);
    expect(entriesOfTranscriptLine(user('Why does it fail?\n<task-notification>agent done</task-notification>')), 'a task notification after the prompt').toEqual([{ role: 'user', text: 'Why does it fail?' }]);
  });

  it('puts the text on the two sides of a removed block on separate lines', () => {
    expect(entriesOfTranscriptLine(user('Why does<system-reminder>be careful</system-reminder>it fail?')), 'text on both sides of a block').toEqual([{ role: 'user', text: 'Why does\nit fail?' }]);
    expect(entriesOfTranscriptLine(user('<system-reminder>be careful</system-reminder>Why does it fail?')), 'a block before the prompt').toEqual([{ role: 'user', text: 'Why does it fail?' }]);
  });

  it('removes context the CLI injected into a user entry', () => {
    expect(entriesOfTranscriptLine(user('<system-reminder>be careful</system-reminder>\nWhy does it fail?')), 'a reminder before the prompt').toEqual([{ role: 'user', text: 'Why does it fail?' }]);
    expect(entriesOfTranscriptLine(user('<command-name>/clear</command-name><command-message>clear</command-message>')), 'a slash command echo').toEqual([]);
    expect(entriesOfTranscriptLine(user('<ide_opened_file>The user opened a.ts</ide_opened_file>')), 'a whole block of another tag').toEqual([]);
    expect(entriesOfTranscriptLine(user([text('<task-notification>agent done</task-notification>')])), 'a background agent notice').toEqual([]);
  });

  it('keeps a prompt that mentions a tag in its text', () => {
    expect(entriesOfTranscriptLine(user('Why does <div> not close here?')), 'a tag inside a sentence').toEqual([{ role: 'user', text: 'Why does <div> not close here?' }]);
  });
});

describe('chooseEntries', () => {
  const entry = (role: 'user' | 'assistant', n: number, size = 100) => ({ role, text: `${n}:`.padEnd(size, 'x') });

  it('keeps the first prompt and the newest entries when the middle does not fit', () => {
    const all = Array.from({ length: 40 }, (_, i) => entry(i % 2 === 0 ? 'user' : 'assistant', i, 500));
    const chosen = chooseEntries(all[0], all.slice(20), 3_000);
    expect(chosen[0]?.text.startsWith('0:'), 'the first prompt leads').toBe(true);
    expect(chosen.at(-1)?.text.startsWith('39:'), 'the newest entry ends the text').toBe(true);
    expect(chosen.reduce((sum, e) => sum + e.text.length, 0), 'the entries fit the budget').toBeLessThanOrEqual(3_000);
  });

  it('does not repeat the first prompt when the newest entries reach back to it', () => {
    const all = [entry('user', 0), entry('assistant', 1), entry('user', 2)];
    expect(chooseEntries(all[0], all), 'each entry once, oldest first').toEqual(all);
  });

  it('cuts one long entry and marks the cut', () => {
    const chosen = chooseEntries(undefined, [{ role: 'assistant', text: 'y'.repeat(10_000) }]);
    expect(chosen[0]?.text.length, 'a long entry is clipped').toBeLessThan(3_100);
    expect(chosen[0]?.text.endsWith('…'), 'the clip is visible').toBe(true);
  });

  it('stays within the input limit', () => {
    const all = Array.from({ length: 200 }, (_, i) => entry('assistant', i, 2_900));
    const chosen = chooseEntries(entry('user', 0, 5_000), all);
    expect(chosen.reduce((sum, e) => sum + e.text.length, 0), 'the text is at most the input limit').toBeLessThanOrEqual(SUMMARY_INPUT_MAX_CHARS);
  });
});

describe('readSummaryInput', () => {
  it('renders the user and assistant text of the conversation in order with the size of the file', () => {
    const path = transcript([user('Fix the build'), assistant([text('Looking at CI.'), { type: 'tool_use', name: 'Bash', input: {} }]), user([{ type: 'tool_result', content: 'SECRET OUTPUT' }]), assistant([text('Fixed.')])]);
    const input = readSummaryInput(path);
    expect(input.text, 'only the conversation text, with its roles').toBe('[user]\nFix the build\n\n[assistant]\nLooking at CI.\n\n[assistant]\nFixed.');
    expect(input.text, 'tool output is left out').not.toContain('SECRET OUTPUT');
    expect(input.transcriptBytes, 'the size of the file at the read').toBeGreaterThan(100);
  });

  it('is empty for a transcript without conversation text', () => {
    expect(readSummaryInput(transcript([JSON.stringify({ type: 'file-history-snapshot' })])).text, 'nothing to summarize').toBe('');
  });

  it('reads the first prompt and the end of a transcript that is larger than the parts it reads', () => {
    const filler = Array.from({ length: 30 }, () => assistant([text('f'.repeat(400_000))]));
    const path = transcript([user('The very first prompt'), ...filler, user('The newest question'), assistant([text('The newest answer')])]);
    const input = readSummaryInput(path);
    expect(input.text.startsWith('[user]\nThe very first prompt'), 'the first prompt leads').toBe(true);
    expect(input.text.endsWith('[assistant]\nThe newest answer'), 'the newest answer ends the text').toBe(true);
    expect(input.text.length, 'the text is at most the limit').toBeLessThanOrEqual(SUMMARY_INPUT_MAX_CHARS);
    expect(input.transcriptBytes, 'the size is of the whole file').toBeGreaterThan(12_000_000);
  });

  it('throws for a file that does not exist', () => {
    expect(() => readSummaryInput(join(root, 'missing.jsonl')), 'an unreadable transcript').toThrow();
  });

  it('refuses a symbolic link in place of the transcript, even one that points to a readable transcript', () => {
    const target = transcript([user('Text of another file')]);
    expect(readSummaryInput(target).text, 'the target itself is readable').toContain('Text of another file');
    const link = join(root, 'linked.jsonl');
    symlinkSync(target, link);
    expect(() => readSummaryInput(link), 'the open with O_NOFOLLOW fails on the link with ELOOP').toThrow(expect.objectContaining({ code: 'ELOOP' }));
  });

  it('refuses a file that is not a regular file, such as a FIFO swapped in at the path, without waiting for a writer', async () => {
    const fifo = join(root, 'swapped.jsonl');
    execFileSync('mkfifo', [fifo]);
    // A writer that opens the FIFO after a while: an open that waits for one returns only then.
    const writer = spawn('/bin/sh', ['-c', 'sleep 2; printf x > "$0"', fifo], { stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => writer.once('exit', () => resolve()));
    const started = Date.now();
    let refused = false;
    try {
      readSummaryInput(fifo);
    } catch {
      refused = true;
    }
    const took = Date.now() - started;
    // Lets the writer finish: it waits for a reader before it can write and end.
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    await exited;
    closeSync(reader);
    expect(refused, 'the FIFO is refused').toBe(true);
    expect(took, 'the read did not wait for the writer').toBeLessThan(1_000);
  });
});

it('reports when text is complete or clipped', () => {
  const file = join(root, 'cut.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'user', message: { content: 'short' } }));
  expect(readSummaryInput(file).cut, 'short transcript is complete').toBe(false);
  writeFileSync(file, JSON.stringify({ type: 'user', message: { content: 'x'.repeat(5000) } }));
  expect(readSummaryInput(file).cut, 'clipped entry is reported').toBe(true);
});

it('compares the chosen entries with every entry of the transcript to say whether something is left out', () => {
  const cutOf = (lines: readonly string[]) => readSummaryInput(transcript(lines)).cut;
  const answer = (size: number) => assistant([text('y'.repeat(size))]);
  expect(cutOf([assistant([text('Welcome back.')]), user('Fix the build'), assistant([text('Done.')])]), 'a complete transcript that starts with an answer').toBe(false);
  expect(cutOf([assistant([text('Only an answer.')])]), 'a complete transcript without a prompt').toBe(false);
  expect(cutOf([]), 'a transcript without conversation').toBe(false);
  expect(cutOf([assistant([text('Welcome back.')]), user('Fix the build'), answer(5_000)]), 'a clipped entry after a first answer').toBe(true);
  // The first prompt stands in front, so as many entries are chosen as there are, and the oldest answer is still missing.
  const long = [answer(2_900), user('Fix the build'), ...Array.from({ length: 6 }, () => answer(2_900))];
  expect(cutOf(long), 'the oldest answer does not fit').toBe(true);
  expect(cutOf([user('Fix the build'), ...Array.from({ length: 12 }, () => answer(2_900))]), 'the middle does not fit').toBe(true);
});
