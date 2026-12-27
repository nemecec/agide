// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS } from '../../../../core/assistant/types';
import { installFakeApi } from '../../../testing/fakeApi';
import { renderHook } from '../../../testing/render';
import { sessionLeaf } from '../../coord/testing/installCoord';
import { useTreeChoices } from './useTreeChoices';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
it.each([true, false])('filters known assistant leaves when state is available: %s', async known => {
  installFakeApi({ ui_list_tree: { nodes: [sessionLeaf('current', 'a', 'Assistant', 'f'), sessionLeaf('older', 'b', 'Assistant', 'f'), sessionLeaf('ordinary', 'c', 'Assistant', 'f')] }, assistant_state: known ? { offered: true, state: { enabled: true, leafId: 'current', settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'ready', unreadable: false, unretired: ['older'] } : undefined });
  const hook = await renderHook(useTreeChoices); cleanups.push(hook.unmount);
  expect(hook.current().senders.map(sender => sender.leafId), 'only identified assistant leaves are excluded').toEqual(known ? ['ordinary'] : ['current', 'older', 'ordinary']);
});
