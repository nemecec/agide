import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { DEFAULT_LAYOUT_ID } from '../src/core/layout/index';
import type { RendererApi } from '../src/shared/ipc';

const pane = (type: string, config: object = {}) => ({ type, version: '^1', configVersion: 1, config });

/** Writes a layout with the tree beside the main surface and the inbox, so tree rows and the inbox card are both reachable. Call it before the app starts. */
export function writeTestLayout(dataDir: string, layoutId: string): void {
  const document = {
    schemaVersion: 1,
    revision: 1,
    id: layoutId,
    title: layoutId,
    instances: { tree: pane('agide/tree'), main: { ...pane('agide/surface-host', { emptyText: 'Open a session or tab from the tree' }), bindings: { node: { context: 'node.current' } } }, inbox: pane('agide/inbox') },
    arrangement: { split: 'row', children: [{ size: 1, tabs: { panes: ['tree'], active: 'tree' } }, { size: 3, tabs: { panes: ['main', 'inbox'], active: 'main' } }] },
  };
  mkdirSync(join(dataDir, 'layouts'), { recursive: true });
  writeFileSync(join(dataDir, 'layouts', `${layoutId}.json`), JSON.stringify(document));
}

async function switchTo(page: Page, layoutId: string): Promise<void> {
  const switched = await page.evaluate((id) => (globalThis as unknown as { api: RendererApi }).api.invoke('layout_switch', { layoutId: id }), layoutId);
  expect(switched, `the layout ${layoutId} is found`).toMatchObject({ ok: true });
  await expect(page.locator('.layout-host'), `the window has the layout ${layoutId}`).toHaveAttribute('data-layout-id', layoutId);
}

/**
 * Switches the window to the test layout and waits until the window shows it. The default layout has the tree and the Inbox tab too,
 * so those say nothing about the switch; its profile rail does, because the test layout has none. A window that starts again has the
 * test layout from the start, and its inbox reads its list before the test attaches a backend to the page, so the switch goes over
 * the default layout: every pane is made again and reads from the backend.
 */
export async function showTestLayout(page: Page, layoutId: string): Promise<void> {
  const rail = page.locator('[data-instance-id="rail"]');
  await switchTo(page, DEFAULT_LAYOUT_ID);
  await expect(rail, 'the window shows the panes of the default layout').toHaveCount(1);
  await switchTo(page, layoutId);
  await expect(rail, 'the panes of the default layout are gone').toHaveCount(0);
  await expect(page.locator('.layout-host .dv-groupview'), 'the test layout has two dock groups').toHaveCount(2);
  await expect(page.getByRole('tab', { name: 'Inbox' }), 'the inbox tab is shown').toBeVisible();
}
