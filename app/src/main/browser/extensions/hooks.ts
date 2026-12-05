import type { Session, WebContents } from 'electron';
import type { ServiceId } from '../../../core/browser/types';

/** What the request handler of a session knows about one request. */
export interface ExtensionRequestFacts {
  readonly url: string;
  readonly initiatorOrigin?: string;
  /** Origin of the requesting frame, when the request has one. */
  readonly frameOrigin?: string;
  /** URL of the requesting web contents' main frame, when the request has web contents. */
  readonly contentsUrl?: string;
  /** The request belongs to a recorded tab. */
  readonly fromTab: boolean;
}

/**
 * What the views ask of the extension host. `ElectronViews`, `attachGuards` and the request handler of each
 * session call these; a run without extensions passes `NO_EXTENSIONS`.
 */
export interface ExtensionSessionHooks {
  /** Before the first view of the service loads; resolves when the session's enabled extensions are loaded. */
  prepare(service: ServiceId, session: Session): Promise<void>;
  /** A view exists and has not loaded yet; called after `prepare` settled or `PREPARE_TIMEOUT_MS` passed, so the host must accept a tab before its own `prepare` has finished. */
  tabCreated(service: ServiceId, leafId: string, contents: WebContents): void;
  tabFocused(contents: WebContents): void;
  /** Before the contents close, for a view that `tabCreated` announced. */
  tabDestroyed(contents: WebContents): void;
  /** A sub-frame navigation (`redirect` false) or redirect to a `chrome-extension:` URL in a tab of the service. */
  extensionFrame(service: ServiceId, url: string, redirect: boolean): boolean;
  /** `not_extension` hands the request to the tab policy. */
  request(service: ServiceId, facts: ExtensionRequestFacts): 'allow' | 'block' | 'not_extension';
  /** Frames of the contents, the main frame included, whose origin is `chrome-extension:` or whose address is an extension page with an opaque origin (a sandboxed page). */
  extensionFrames(contents: WebContents): number;
}

const EXTENSION_SCHEME = 'chrome-extension:';

/** The parts of a web contents that the frame count reads, so a test needs no Electron. */
interface FrameTree {
  readonly mainFrame: { readonly framesInSubtree: readonly { readonly origin: string; readonly url: string }[] };
}

function isExtensionFrame(frame: { readonly origin: string; readonly url: string }): boolean {
  try {
    return frame.origin.startsWith(EXTENSION_SCHEME) || frame.url.startsWith(EXTENSION_SCHEME);
  } catch {
    // A frame that went away between listing and reading has nothing on screen.
    return false;
  }
}

/**
 * The frames of the contents, the main frame included, that belong to an extension: their origin is
 * `chrome-extension:`, or their address is an extension page with an opaque origin (a sandboxed page).
 * The frame tree comes from the main process, so a page cannot change it.
 */
export function countExtensionFrames(contents: FrameTree): number {
  try {
    return contents.mainFrame.framesInSubtree.filter(isExtensionFrame).length;
  } catch {
    // The contents are gone.
    return 0;
  }
}

/** The hooks of a run without extensions: no frame allowed, every request to the tab policy. */
export const NO_EXTENSIONS: ExtensionSessionHooks = Object.freeze({
  prepare: () => Promise.resolve(),
  tabCreated: () => undefined,
  tabFocused: () => undefined,
  tabDestroyed: () => undefined,
  extensionFrame: () => false,
  request: () => 'not_extension' as const,
  extensionFrames: (contents: WebContents) => countExtensionFrames(contents),
});
