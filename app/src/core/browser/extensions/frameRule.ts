import type { ExtensionId, PermissionSummary } from './types';

/**
 * The frame rule. A frame that a page or a content script inserts for a web-accessible resource with
 * `use_dynamic_url` navigates twice: first to a host that is a random UUID, which differs per session and per app start and
 * which the main process cannot map to an extension, then by a redirect to the extension's id, where the frame commits. Both
 * steps are decided here. A page's own frame by the plain id for a dynamic resource is refused, as Chromium refuses it.
 */

export interface EnabledExtension {
  readonly id: ExtensionId;
  readonly webAccessible: PermissionSummary['webAccessible'];
}

export type FrameVerdict =
  | { readonly allow: true; readonly rule: 'dynamic_step' | 'extension_frame' }
  | { readonly allow: false; readonly rule: 'no_extension' | 'not_enabled' | 'not_web_accessible' | 'not_a_url' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[a-p]{32}$/;
/** An escaped slash, backslash or dot: the path is matched as it is written, so such an escape could carry a separator or a dot segment past a star. */
const ESCAPED_SEPARATOR = /%(?:2f|5c|2e)/i;

const refuse = (rule: Extract<FrameVerdict, { allow: false }>['rule']): FrameVerdict => ({ allow: false, rule });

/** A star matches any run of characters inside one path segment; every other character stands for itself. */
function globMatches(glob: string, path: string): boolean {
  const body = glob
    .replace(/^\/+/, '')
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${body}$`).test(path);
}

const resourceMatches = (extension: EnabledExtension, path: string, dynamic: boolean): boolean =>
  extension.webAccessible.some((entry) => entry.useDynamicUrl === dynamic && entry.resources.some((glob) => globMatches(glob, path)));

/**
 * For a sub-frame navigation or redirect to a `chrome-extension:` URL in a tab of a session; `enabled` are the extensions
 * loaded in that session. `step` is `navigate` for the first navigation and `redirect` for a redirect of it.
 */
export function decideExtensionFrame(input: { readonly url: string; readonly step: 'navigate' | 'redirect'; readonly enabled: readonly EnabledExtension[] }): FrameVerdict {
  const { enabled, step } = input;
  if (enabled.length === 0) return refuse('no_extension');
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return refuse('not_a_url');
  }
  if (url.protocol !== 'chrome-extension:' || url.username !== '' || url.password !== '' || url.port !== '') return refuse('not_a_url');
  if (ESCAPED_SEPARATOR.test(url.pathname)) return refuse('not_web_accessible');
  const host = url.host.toLowerCase();
  const path = url.pathname.replace(/^\//, '');

  if (UUID.test(host)) {
    if (step !== 'navigate') return refuse('not_enabled');
    return enabled.some((extension) => resourceMatches(extension, path, true)) ? { allow: true, rule: 'dynamic_step' } : refuse('not_web_accessible');
  }
  const extension = ID.test(host) ? enabled.find((candidate) => candidate.id === host) : undefined;
  if (extension === undefined) return refuse('not_enabled');
  return resourceMatches(extension, path, step === 'redirect') ? { allow: true, rule: 'extension_frame' } : refuse('not_web_accessible');
}
