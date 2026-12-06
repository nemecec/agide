// The coordination phase of `pnpm visual-check` (0050 section 5.11). This stub opens the Resources pane, which shows its empty state
// while the leases and messages are not built, and notes that the phase is not built yet. Owner: 0050 w-coord-ui.
import { closeApp, invoke, shoot, sleep, startApp, writeLayout } from './harness.mjs';

export async function phaseCoord(context) {
  const instance = await startApp(context, { name: 'coord' });
  try {
    writeLayout(instance, 'coord', { panes: { coord: 'agide/coord' }, tabs: ['coord', 'main', 'inbox'], active: 'coord' });
    await sleep(500);
    await invoke(instance, 'layout_switch', { layoutId: 'coord' });
    await instance.page.getByTestId('coord-pane').waitFor({ timeout: 15_000 });
    await shoot(context, instance, '17-coord-stub');
    context.run.note('phase coord: not built yet');
  } finally {
    await closeApp(instance);
  }
}
