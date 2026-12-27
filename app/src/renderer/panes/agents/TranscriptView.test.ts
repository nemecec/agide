// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { TranscriptView } from './TranscriptView';

let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); rendered = undefined; });
const transcript = (text: string) => ({ available: true, entries: [{ role: 'assistant', text }], truncated: false });

describe('transcript selection', () => {
  it('keeps the selected transcript when a previous agent replies late', async () => {
    let answer!: (value: unknown) => void;
    const pending = new Promise((resolve) => { answer = resolve; });
    const fake = installFakeApi({ agents_transcript: () => pending });
    rendered = await render(createElement(TranscriptView, { sessionId: 'session', agentKey: 'first' }));
    fake.respond('agents_transcript', transcript('<b>current agent</b>'));
    await rendered.rerender(createElement(TranscriptView, { sessionId: 'session', agentKey: 'second' }));
    await act(async () => answer(transcript('previous agent')));
    expect(rendered.container.textContent).toContain('<b>current agent</b>');
    expect(rendered.container.textContent).not.toContain('previous agent');
    expect(rendered.container.querySelector('b')).toBeNull();
  });

  it('shows a refusal and recovers when another transcript is selected', async () => {
    const fake = installFakeApi({ agents_transcript: { ok: false, error: { code: 'refused', message: 'Transcript is outside this folder' } } });
    rendered = await render(createElement(TranscriptView, { sessionId: 'session', agentKey: 'first' }));
    expect(rendered.container.textContent).toContain('Transcript is outside this folder');
    expect(rendered.container.textContent).not.toContain('Loading transcript');
    fake.respond('agents_transcript', transcript('Available transcript'));
    await rendered.rerender(createElement(TranscriptView, { sessionId: 'session', agentKey: 'second' }));
    expect(rendered.container.textContent).toContain('Available transcript');
    expect(rendered.container.textContent).not.toContain('outside this folder');
  });

  it('refreshes the transcript when agent activity changes', async () => {
    const fake = installFakeApi({ agents_transcript: { available: false, entries: [], truncated: false } });
    rendered = await render(createElement(TranscriptView, { sessionId: 's', agentKey: 'a' }));
    fake.respond('agents_transcript', { available: true, entries: [{ role: 'assistant', text: 'Working' }], truncated: false });
    await act(async () => fake.emit({ type: 'agents.changed' } as never));
    expect(rendered.container.textContent, 'agent activity refreshes the transcript').toContain('Working');
  });

  it('shows each answer of a slow read and reads again when the agent worked meanwhile', async () => {
    const answers: ((value: unknown) => void)[] = [];
    const fake = installFakeApi({ agents_transcript: () => new Promise((resolve) => { answers.push(resolve); }) });
    rendered = await render(createElement(TranscriptView, { sessionId: 's', agentKey: 'a' }));
    for (const text of ['first answer', 'second answer']) {
      await act(async () => fake.emit({ type: 'agents.changed' } as never));
      await act(async () => fake.emit({ type: 'agents.changed' } as never));
      await act(async () => answers.at(-1)!(transcript(text)));
      expect(rendered.container.textContent, 'the transcript while the next read is under way').toContain(text);
    }
    expect(answers, 'one read at the start and one after each answer').toHaveLength(3);
  });
});

it('bounds drawn entries and escapes transcript text', async () => {
  installFakeApi({ agents_transcript: { available: true, entries: Array.from({ length: 250 }, () => ({ role: 'assistant', text: 'read\u202Efile' })), truncated: false } });
  rendered = await render(createElement(TranscriptView, { sessionId: 's', agentKey: 'a' }));
  expect(rendered.container.querySelectorAll('pre')).toHaveLength(100);
  expect(rendered.container.textContent).toContain('read\\u{202E}file');
  expect(rendered.container.textContent).toContain('More entries');
});
it('reads the preceding page with its cursor and can return to the latest entries', async () => {
  const fake = installFakeApi({ agents_transcript: (input: unknown) => (input as { before?: unknown }).before === undefined ? { ...transcript('latest'), truncated: true, previous: { end: 100, block: 20 } } : transcript('earlier') });
  rendered = await render(createElement(TranscriptView, { sessionId: 's', agentKey: 'a' }));
  await act(async () => [...rendered!.container.querySelectorAll('button')].find(button => button.textContent === 'Read earlier entries')!.click());
  expect(fake.invoke).toHaveBeenCalledWith('agents_transcript', { sessionId: 's', agentKey: 'a', before: { end: 100, block: 20 } });
  expect(rendered.container.textContent).toContain('earlier');
  await act(async () => [...rendered!.container.querySelectorAll('button')].find(button => button.textContent === 'Latest entries')!.click());
  expect(rendered.container.textContent).toContain('latest');
});
