// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { flush, render, type Rendered } from '../../testing/render';
import { useCoordPaneData, type CoordPaneData } from './useCoordPaneData';
import { installCoord } from './testing/installCoord';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

let latest: CoordPaneData | undefined;
function Probe(): null {
  latest = useCoordPaneData();
  return null;
}

describe('the settings part of the pane data (coordinates: coord.settings_changed of 0050 section 5.9)', () => {
  it('reads the settings again when they change elsewhere, and not after other events', async () => {
    const installed = installCoord({ settings: { waitAlertMinutes: 30 } });
    rendered = await render(createElement(Probe));
    await flush();
    expect(installed.coord.callsOf('coord_settings').length, 'read once at the start').toBe(1);
    expect(latest?.settings?.waitAlertMinutes, 'the first answer').toBe(30);
    installed.coord.state.settings = { waitAlertMinutes: 5 };
    await act(async () => installed.api.emit({ type: 'coord.resource_changed', resourceId: 'disk-home' }));
    await flush();
    expect(installed.coord.callsOf('coord_settings').length, 'another event reads nothing').toBe(1);
    await act(async () => installed.api.emit({ type: 'coord.settings_changed', keys: ['waitAlertMinutes'] }));
    await flush();
    expect(installed.coord.callsOf('coord_settings').length, 'read again').toBe(2);
    expect(latest?.settings?.waitAlertMinutes, 'the changed value').toBe(5);
  });
});
