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

  it('keeps the newest transcript of an agent when an earlier read answers late', async () => {
    let answer!: (value: unknown) => void;
    const pending = new Promise((resolve) => { answer = resolve; });
    const fake = installFakeApi({ agents_transcript: () => pending });
    rendered = await render(createElement(TranscriptView, { sessionId: 's', agentKey: 'a' }));
    fake.respond('agents_transcript', transcript('newest answer'));
    await act(async () => fake.emit({ type: 'agents.changed' } as never));
    await act(async () => answer(transcript('earlier answer')));
    expect(rendered.container.textContent, 'the transcript that was asked for last').toContain('newest answer');
    expect(rendered.container.textContent, 'the late answer').not.toContain('earlier answer');
  });
});
