import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { splitInjectedSpans } from '../session/injectedText';
import { readSummaryInput } from './transcriptInput';
import { SUMMARY_INPUT_MAX_CHARS } from './types';
vi.mock('../session/injectedText', async (original) => {
  const actual = await original<typeof import('../session/injectedText')>();
  return { ...actual, splitInjectedSpans: vi.fn(actual.splitInjectedSpans) };
});
const root = mkdtempSync(join(tmpdir(), 'summary-bounds-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const entry = (type: string, content: unknown) => JSON.stringify({ type, message: { content } });
it.each([400_000, 9_000_000])('bounds a first image prompt of %s bytes', size => {
  const path = join(root, `${size}.jsonl`);
  writeFileSync(path, [entry('user', [{ type: 'text', text: 'FIRST PROMPT' }, { type: 'image', data: 'a'.repeat(size) }]), JSON.stringify({ padding: 'x'.repeat(4_200_000) }), entry('assistant', 'LATEST')].join('\n'));
  const result = readSummaryInput(path);
  expect(result.text, 'tail remains readable beyond an oversized line').toContain('LATEST');
  expect(result.text.includes('FIRST PROMPT'), 'head search keeps a large prompt within its bounded limit').toBe(size === 400_000);
});
it('counts separators in the rendered character budget', () => {
  const path = join(root, 'tiny.jsonl');
  writeFileSync(path, Array.from({ length: 4000 }, () => entry('user', 'x'.repeat(100))).join('\n'));
  expect(readSummaryInput(path).text.length, 'all delimiters fit within the input budget').toBeLessThanOrEqual(SUMMARY_INPUT_MAX_CHARS);
});

it.each(['\n', '{\n', '{"user":\n'])('bounds parsing work for repeated malformed lines %s', line => {
  const path = join(root, 'malformed.jsonl');
  writeFileSync(path, line.repeat(100_000));
  const parse = vi.spyOn(JSON, 'parse');
  try {
    readSummaryInput(path);
    expect(parse.mock.calls.length, 'both ends have a fixed parse budget independent of line count').toBeLessThanOrEqual(65_536);
  } finally { parse.mockRestore(); }
});

it('bounds the work for one line of countless blank text blocks', () => {
  const path = join(root, 'blocks.jsonl');
  writeFileSync(path, entry('user', Array.from({ length: 200_000 }, () => ' ')));
  vi.mocked(splitInjectedSpans).mockClear();
  expect(readSummaryInput(path).text, 'blank blocks hold no text').toBe('');
  expect(vi.mocked(splitInjectedSpans).mock.calls.length, 'both ends have a fixed budget independent of block count').toBeLessThanOrEqual(65_536);
});

it('reads the end of an answer that has countless text blocks', () => {
  const path = join(root, 'answer-blocks.jsonl');
  writeFileSync(path, entry('assistant', [...Array.from({ length: 300_000 }, () => 'a'), 'THE END']));
  const { text } = readSummaryInput(path);
  expect(text.endsWith('[assistant]\nTHE END'), 'the last block ends the text').toBe(true);
  expect(text.length, 'the text is at most the limit').toBeLessThanOrEqual(SUMMARY_INPUT_MAX_CHARS);
});

const toolLines = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => (i % 2 === 0 ? entry('assistant', [{ type: 'tool_use', name: 'Bash', input: { command: 'c'.repeat(300) } }]) : entry('user', [{ type: 'tool_result', content: 'r'.repeat(900) }])));

it('keeps the current task of a session behind its many tool lines, in the order of the transcript', () => {
  const path = join(root, 'tools.jsonl');
  writeFileSync(path, [entry('user', 'FIRST PROMPT'), entry('assistant', ['ANSWER', 'SECOND PART']), entry('user', 'CURRENT TASK'), ...toolLines(5000), entry('assistant', 'LATEST'), ''].join('\n'));
  expect(readSummaryInput(path).text, 'all text of the conversation, no tool line').toBe('[user]\nFIRST PROMPT\n\n[assistant]\nANSWER\n\n[assistant]\nSECOND PART\n\n[user]\nCURRENT TASK\n\n[assistant]\nLATEST');
});

it('finds the first prompt behind many lines without text', () => {
  const path = join(root, 'late-prompt.jsonl');
  writeFileSync(path, [...toolLines(3000), entry('user', 'FIRST PROMPT'), ...toolLines(9000), entry('assistant', 'LATEST')].join('\n'));
  expect(readSummaryInput(path).text, 'the first prompt is before the part that is read from the end').toBe('[user]\nFIRST PROMPT\n\n[assistant]\nLATEST');
});

it('stops when the input is full', () => {
  const path = join(root, 'full.jsonl');
  writeFileSync(path, Array.from({ length: 4000 }, () => entry('user', 'x'.repeat(1000))).join('\n'));
  const parse = vi.spyOn(JSON, 'parse');
  try {
    readSummaryInput(path);
    expect(parse.mock.calls.length, 'older lines than the input holds are not parsed').toBeLessThan(40);
  } finally { parse.mockRestore(); }
});

it('says that a transcript is cut when the scan ends at its limit before the start of the file', () => {
  const path = join(root, 'scan-limit.jsonl');
  const ending = [entry('user', 'CURRENT TASK'), entry('assistant', 'LATEST')];
  writeFileSync(path, [entry('assistant', 'EARLY ANSWER'), ...Array.from({ length: 60_000 }, () => '{}'), ...ending].join('\n'));
  const cut = readSummaryInput(path);
  expect(cut.text, 'the early answer is out of reach').not.toContain('EARLY ANSWER');
  expect(cut.cut, 'what the scan did not reach is left out').toBe(true);
  writeFileSync(path, [entry('assistant', 'EARLY ANSWER'), ...Array.from({ length: 100 }, () => '{}'), ...ending].join('\n'));
  const whole = readSummaryInput(path);
  expect(whole.text, 'the early answer is in reach').toContain('EARLY ANSWER');
  expect(whole.cut, 'lines without text leave nothing out').toBe(false);
});
