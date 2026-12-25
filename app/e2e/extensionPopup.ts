import { expect, type ElectronApplication, type Page } from '@playwright/test';

/** Opens the popup of an extension of `web` for the tab with these web contents from the app window, as its toolbar button does. The popup has loaded, so its scripts listen for clicks. */
export async function openExtensionPopup(app: ElectronApplication, page: Page, extensionId: string, contentsId: number): Promise<Page> {
  await page.evaluate(
    ([id, tabId]) =>
      (globalThis as unknown as { browserAction: { activate(partition: string, details: unknown): Promise<void> } }).browserAction.activate('persist:web', {
        eventType: 'click',
        extensionId: id,
        tabId,
        anchorRect: { x: 0, y: 0, width: 16, height: 16 },
      }),
    [extensionId, contentsId] as const,
  );
  const prefix = `chrome-extension://${extensionId}/`;
  let popup: Page | undefined;
  await expect.poll(() => (popup = app.windows().find((candidate) => candidate.url().startsWith(prefix))) !== undefined, { message: 'the popup opened' }).toBe(true);
  await popup!.waitForLoadState('load');
  return popup!;
}

/** The addresses of the frames of these web contents that show a page of the extension. */
export function extensionFrames(app: ElectronApplication, contentsId: number, extensionId: string): Promise<string[]> {
  return app.evaluate(
    ({ webContents }, [id, prefix]) => (webContents.fromId(id)?.mainFrame.framesInSubtree ?? []).map((frame) => frame.url).filter((url) => url.startsWith(prefix)),
    [contentsId, `chrome-extension://${extensionId}/`] as const,
  );
}
