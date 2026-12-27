// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import { resetAgentsFeeds, useAgents } from './useAgents';

let hook: HookRender<ReturnType<typeof useAgents>> | undefined;
const answer = (session: string) => ({ agents: [], waitingSessions: [session], settings: { removeDoneAfterSeconds: 10, removeFailedAfterSeconds: 300, maxConcurrentAppStarted: 4 } });
beforeEach(() => { vi.useFakeTimers(); resetAgentsFeeds(); });
afterEach(async () => { await hook?.unmount(); hook = undefined; vi.useRealTimers(); });

describe('shared agent feed', () => {
  it('keeps the newest list when an older event load finishes last', async () => {
    let release!: (value: ReturnType<typeof answer>) => void;
    const pending = new Promise<ReturnType<typeof answer>>((resolve) => { release = resolve; });
    const fake = installFakeApi({ agents_list: () => pending });
    hook = await renderHook(useAgents);
    fake.respond('agents_list', answer('current'));
    await act(async () => fake.emit({ type: 'agents.changed' } as never));
    await act(async () => release(answer('old')));
    expect(hook.current().waitingSessions).toEqual(['current']);
  });

  it('discards a load that completes after the last subscriber leaves', async () => {
    let release!: (value: ReturnType<typeof answer>) => void;
    const pending = new Promise<ReturnType<typeof answer>>((resolve) => { release = resolve; });
    const fake = installFakeApi({ agents_list: () => pending });
    hook = await renderHook(useAgents);
    await hook.unmount();
    hook = undefined;
    expect(fake.subscriberCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => release(answer('closed-session')));
    fake.respond('agents_list', () => new Promise(() => undefined));
    hook = await renderHook(useAgents);
    expect(hook.current().waitingSessions, 'a reopened view waits for its own list').toEqual([]);
  });
});
