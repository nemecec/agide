// @vitest-environment jsdom
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { PaneVisibility } from '../PaneVisibility';
import { SessionPeek } from './SessionPeek';

const sequences = vi.hoisted(() => [] as unknown[]);
vi.mock('@xterm/xterm', () => ({ Terminal: class { loadAddon() {} open() {} dispose() {} write() {} options = {}; parser = { registerCsiHandler: (id: unknown) => void sequences.push(id) }; } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('../../theme/terminalOptions', () => ({ currentTerminalOptions: () => ({}), followTheme: () => () => {} }));

it('reports a peek as viewed only while its pane is visible', async () => {
  const fake = installFakeApi({ session_read_output: {}, inbox_set_viewing: {} });
  const pane = (value: boolean) => createElement(PaneVisibility.Provider, { value }, createElement(SessionPeek, { sessionId: 'session', onBack: () => {} }));
  const rendered = await render(pane(true));
  try {
    expect(fake.invoke, 'the visible peek reports its session').toHaveBeenLastCalledWith('inbox_set_viewing', { sessionId: 'session' });
    expect(sequences, 'the sequences that the peek bounds').toEqual([{ final: 'b' }]);
    await rendered.rerender(pane(false));
    expect(fake.invoke, 'hiding the pane clears the viewing session').toHaveBeenLastCalledWith('inbox_set_viewing', {});
    await rendered.rerender(pane(true));
    expect(fake.invoke, 'showing the pane reports its session again').toHaveBeenLastCalledWith('inbox_set_viewing', { sessionId: 'session' });
  } finally { await rendered.unmount(); }
});
