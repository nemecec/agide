import { describe, expect, it } from 'vitest';
import { countExtensionFrames, NO_EXTENSIONS } from './hooks';

interface FakeFrame {
  readonly origin: string;
  readonly url?: string;
}

/** Contents as Electron describes them: the first frame is the main frame, and its subtree lists itself and then the frames below it. */
function contentsWith(frames: readonly FakeFrame[]) {
  const [main, ...below] = frames.map((frame) => ({ origin: frame.origin, url: frame.url ?? '' }));
  const mainFrame = { ...main!, framesInSubtree: [] as { origin: string; url: string }[] };
  mainFrame.framesInSubtree.push(mainFrame, ...below);
  return { mainFrame };
}

const PAGE: FakeFrame = { origin: 'https://example.com', url: 'https://example.com/login' };
const EXTENSION_FRAME: FakeFrame = { origin: 'chrome-extension://0f0e0d0c-0b0a-4908-8706-050403020100', url: 'chrome-extension://0f0e0d0c-0b0a-4908-8706-050403020100/overlay/menu.html' };

describe('countExtensionFrames', () => {
  it('counts the frames below the main frame whose origin is an extension, not only the main frame', () => {
    expect(countExtensionFrames(contentsWith([PAGE, EXTENSION_FRAME, EXTENSION_FRAME, { origin: 'https://other.example' }])), 'two extension frames').toBe(2);
  });

  it('counts the main frame when it is itself an extension page, as in a tab that shows a popup or an options page', () => {
    expect(countExtensionFrames(contentsWith([EXTENSION_FRAME, PAGE])), 'an extension page as the main frame').toBe(1);
    expect(countExtensionFrames(contentsWith([EXTENSION_FRAME])), 'an extension page alone').toBe(1);
    expect(countExtensionFrames(contentsWith([EXTENSION_FRAME, EXTENSION_FRAME, PAGE])), 'the main frame and a frame below it').toBe(2);
  });

  it('counts nothing for a page with no extension frame', () => {
    expect(countExtensionFrames(contentsWith([PAGE, { origin: 'https://other.example' }])), 'web frames only').toBe(0);
  });

  it('counts a frame whose origin is opaque but whose address is an extension page', () => {
    expect(countExtensionFrames(contentsWith([PAGE, { origin: 'null', url: EXTENSION_FRAME.url as string }])), 'sandboxed extension page').toBe(1);
  });

  it('does not count an origin that only contains the scheme name', () => {
    expect(countExtensionFrames(contentsWith([{ origin: 'https://chrome-extension.example' }, { origin: 'null', url: 'https://example.com/?u=chrome-extension://x' }])), 'look-alikes').toBe(0);
  });

  it('skips a frame that cannot be read and still counts the others', () => {
    const unreadable = {
      get origin(): string {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed');
      },
      url: '',
    };
    const contents = { mainFrame: { framesInSubtree: [unreadable, { ...EXTENSION_FRAME, url: '' }] } };
    expect(countExtensionFrames(contents), 'the readable extension frame').toBe(1);
  });

  it('answers 0 for contents that are gone', () => {
    const gone = {
      get mainFrame(): never {
        throw new Error('Object has been destroyed');
      },
    };
    expect(countExtensionFrames(gone), 'destroyed contents').toBe(0);
  });
});

describe('NO_EXTENSIONS', () => {
  it('allows no extension frame and hands every request to the tab policy', () => {
    expect(NO_EXTENSIONS.extensionFrame('web', 'chrome-extension://abc/menu.html', false), 'frame navigation').toBe(false);
    expect(NO_EXTENSIONS.extensionFrame('web', 'chrome-extension://abc/menu.html', true), 'frame redirect').toBe(false);
    expect(NO_EXTENSIONS.request('web', { url: 'https://example.com/', fromTab: true }), 'tab request').toBe('not_extension');
    expect(NO_EXTENSIONS.request('web', { url: 'https://example.com/', initiatorOrigin: 'chrome-extension://abc', fromTab: false }), 'extension request').toBe('not_extension');
  });

  it('prepares at once and ignores tab events', async () => {
    await expect(NO_EXTENSIONS.prepare('web', {} as never), 'prepare resolves').resolves.toBeUndefined();
    expect(() => {
      NO_EXTENSIONS.tabCreated('web', 'leaf', {} as never);
      NO_EXTENSIONS.tabFocused({} as never);
      NO_EXTENSIONS.tabDestroyed({} as never);
    }, 'tab events').not.toThrow();
  });

  it('counts the extension frames of the frame tree, so the credential gate holds without a host', () => {
    expect(NO_EXTENSIONS.extensionFrames(contentsWith([PAGE, EXTENSION_FRAME]) as never), 'one extension frame').toBe(1);
  });

  it('cannot be changed by a caller', () => {
    expect(Object.isFrozen(NO_EXTENSIONS), 'frozen').toBe(true);
  });
});
