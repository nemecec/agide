import { hostAllowed } from '../../../core/browser/extensions/hostRules';
import type { ExtensionId, HostPattern } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';

/**
 * What an extension may do through the library's handlers once the sender binding has named it (record 0049 section 4.10).
 * The library acts on any tab and window of its session and on every cookie of the session; these rules narrow that before the
 * library's handler runs:
 * - `tabs.update` with an address follows the rule of `createTab`: an http or https address the user could open, of the same
 *   service, on the extension's allowed hosts or page hosts, in a leaf tab. The library loads it with `loadURL`, which no
 *   navigation guard sees.
 * - `tabs.remove` closes only leaves that the extension opened in this run, and the extension's own windows that the host opened.
 * - `tabs.insertCSS` styles only a leaf whose host the extension reaches.
 * - `windows.update` and `windows.remove` act only on a window the host opened for the extension, so the app window stays.
 * - `cookies.*` needs the manifest's `cookies` permission and reaches only hosts that both the manifest's host permissions and
 *   the user's allowed hosts cover; `cookies.onChanged` reaches only an extension that may see the cookie.
 * The other handlers read the session's tabs, windows and frames or act on the extension's own state, and pass.
 * A guarded call reads its arguments as the library's handler reads them and goes on rebuilt in one shape, with only the values
 * the handler reads, so the rule and the library never see different values.
 */

/** A loaded extension as the rules see it. */
export interface GuardedExtension {
  readonly id: ExtensionId;
  readonly allowHosts: readonly HostPattern[];
  readonly pageHosts: readonly HostPattern[];
  /** The manifest's `permissions`. */
  readonly permissions: readonly string[];
  /** The manifest's `host_permissions` (match patterns). */
  readonly hostPermissions: readonly string[];
}

/** A tab the library knows: a leaf of Agide's tree or an extension's own window. */
export interface CallTab {
  readonly leaf: boolean;
  /** The extension that opened the leaf in this run. */
  readonly createdBy?: ExtensionId;
  /** The extension for which the host opened the window that shows this tab. */
  readonly windowOwner?: ExtensionId;
  readonly url: string;
}

export interface CallDeps {
  readonly service: ServiceId;
  /** The extension when it is loaded in the session. */
  extension(extensionId: ExtensionId): GuardedExtension | undefined;
  /** The library's tab of the id, or its active tab when the id is absent or 0, as the library resolves it. */
  tab(tabId: unknown): CallTab | undefined;
  ownsWindow(extensionId: ExtensionId, windowId: number): boolean;
  /** An http or https address the address policy lets the user open, in its normal form. */
  userAddress(url: string): string | undefined;
  serviceForUrl(url: string): ServiceId;
}

export type CallVerdict =
  | { readonly allow: false }
  | { readonly allow: true; readonly args: readonly unknown[]; readonly result?: (value: unknown) => unknown };

const REFUSE: CallVerdict = { allow: false };

const MATCH_PATTERN = /^(?:\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)\//i;

/** Whether one of the manifest's match patterns covers the host. */
export function manifestCovers(host: string, patterns: readonly string[]): boolean {
  const name = host.toLowerCase();
  for (const pattern of patterns) {
    if (pattern === '<all_urls>') return true;
    const patternHost = MATCH_PATTERN.exec(pattern)?.[1]?.toLowerCase();
    if (patternHost === undefined || patternHost === '') continue;
    if (patternHost === '*') return true;
    if (patternHost.startsWith('*.') ? name === patternHost.slice(2) || name.endsWith(patternHost.slice(1)) : name === patternHost) return true;
  }
  return false;
}

/** The host is on the user's allowed hosts and the manifest's host permissions cover it. */
function hostReachable(host: string, extension: GuardedExtension): boolean {
  return host !== '' && hostAllowed(host, extension.allowHosts) && manifestCovers(host, extension.hostPermissions);
}

function hostOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/** The cookie's domain, without its leading dot, is a host the extension reaches. */
export function cookieVisible(cookie: unknown, extension: GuardedExtension): boolean {
  if (typeof cookie !== 'object' || cookie === null) return false;
  const domain = (cookie as { domain?: unknown }).domain;
  return typeof domain === 'string' && hostReachable(domain.replace(/^\./, ''), extension);
}

const pass = (args: readonly unknown[], result?: (value: unknown) => unknown): CallVerdict => (result === undefined ? { allow: true, args } : { allow: true, args, result });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * `tabs.update(tabId?, properties)` read as the library reads it: a number that is not 0 names the tab, otherwise the active
 * tab of the current window; the properties are the first argument when it is an object, otherwise the second. The library
 * reads only `url`, `muted` and `active`, so the call goes on with those alone, in one shape.
 */
function updateTab(extension: GuardedExtension, args: readonly unknown[], deps: CallDeps): CallVerdict {
  const [first, second] = args;
  const tabId = typeof first === 'number' && first !== 0 && !Number.isNaN(first) ? first : undefined;
  const given = typeof first === 'object' ? first : second;
  const props = isRecord(given) ? given : {};
  const checked: Record<string, unknown> = {};
  if (typeof props.muted === 'boolean') checked.muted = props.muted;
  if (props.active) checked.active = true;
  const url = props.url;
  if (url) {
    if (typeof url !== 'string') return REFUSE;
    const tab = deps.tab(tabId);
    if (tab === undefined || !tab.leaf) return REFUSE;
    const address = deps.userAddress(url);
    if (address === undefined || deps.serviceForUrl(address) !== deps.service) return REFUSE;
    if (!hostAllowed(new URL(address).hostname, [...extension.allowHosts, ...extension.pageHosts])) return REFUSE;
    checked.url = address;
  }
  return pass(tabId === undefined ? [checked] : [tabId, checked]);
}

/**
 * `tabs.remove(tabIds)`: one id or a list (a gap in a list counts as an id that is no number). Each id names a leaf that the
 * calling extension opened, or the tab of a window the host opened for the calling extension, which the host then closes.
 */
function removeTabs(extension: GuardedExtension, args: readonly unknown[], deps: CallDeps): CallVerdict {
  const ids = Array.isArray(args[0]) ? Array.from(args[0] as unknown[]) : [args[0]];
  const own = ids.every((id) => {
    if (typeof id !== 'number' || id === 0) return false;
    const tab = deps.tab(id);
    if (tab === undefined) return false;
    return tab.leaf ? tab.createdBy === extension.id : tab.windowOwner === extension.id;
  });
  return own ? pass([[...ids]]) : REFUSE;
}

/** `tabs.insertCSS(tabId, details)`: the library has no active-tab fallback here and reads only `details.code`. */
function insertCss(extension: GuardedExtension, args: readonly unknown[], deps: CallDeps): CallVerdict {
  const [id, details] = args;
  if (typeof id !== 'number' || id === 0 || !isRecord(details)) return REFUSE;
  const code = details.code;
  if (code && typeof code !== 'string') return REFUSE;
  const tab = deps.tab(id);
  const host = hostOf(tab?.url);
  if (tab === undefined || !tab.leaf || host === undefined || !hostReachable(host, extension)) return REFUSE;
  return pass([id, code ? { code } : {}]);
}

/** `windows.update(windowId, properties)` and `windows.remove(windowId)`; the library reads only `state` of the properties. */
function ownWindow(extension: GuardedExtension, handlerName: string, args: readonly unknown[], deps: CallDeps): CallVerdict {
  const [id, given] = args;
  if (typeof id !== 'number' || !deps.ownsWindow(extension.id, id)) return REFUSE;
  if (handlerName === 'windows.remove') return pass([id]);
  const state = isRecord(given) ? given.state : undefined;
  return pass([id, typeof state === 'string' ? { state } : {}]);
}

function defined(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

/**
 * The url's host, and for `set` the domain, must be reachable. `set` goes on with only the fields Electron's `cookies.set`
 * reads; `getAll` results are filtered by the cookie's own domain.
 */
function cookies(extension: GuardedExtension, handlerName: string, args: readonly unknown[]): CallVerdict {
  if (!extension.permissions.includes('cookies')) return REFUSE;
  if (handlerName === 'cookies.getAllCookieStores') return pass([]);
  const details = args[0];
  if (!isRecord(details)) return REFUSE;
  if (handlerName === 'cookies.getAll') {
    const { url, name, domain, path, secure, session } = details;
    return pass([defined({ url, name, domain, path, secure, session })], (value) => (Array.isArray(value) ? value.filter((cookie) => cookieVisible(cookie, extension)) : []));
  }
  const host = hostOf(details.url);
  if (host === undefined || !hostReachable(host, extension)) return REFUSE;
  if (handlerName === 'cookies.set') {
    const domain = details.domain;
    if (domain !== undefined && (typeof domain !== 'string' || !hostReachable(domain.replace(/^\./, ''), extension))) return REFUSE;
    const { url, name, value, path, secure, httpOnly, expirationDate, sameSite } = details;
    return pass([defined({ url, name, value, domain, path, secure, httpOnly, expirationDate, sameSite })]);
  }
  if (handlerName === 'cookies.get' || handlerName === 'cookies.remove') return pass([defined({ url: details.url, name: details.name })]);
  return REFUSE;
}

/** The verdict on a call of a loaded extension to one of the library's handlers, before the handler runs. */
export function decideCall(extensionId: ExtensionId, handlerName: string, args: readonly unknown[], deps: CallDeps): CallVerdict {
  const extension = deps.extension(extensionId);
  if (extension === undefined) return REFUSE;
  if (handlerName.startsWith('cookies.')) return cookies(extension, handlerName, args);
  switch (handlerName) {
    case 'tabs.update':
      return updateTab(extension, args, deps);
    case 'tabs.remove':
      return removeTabs(extension, args, deps);
    case 'tabs.insertCSS':
      return insertCss(extension, args, deps);
    case 'windows.update':
    case 'windows.remove':
      return ownWindow(extension, handlerName, args, deps);
    default:
      return pass(args);
  }
}

export interface CookieEventDeps {
  /** The extensions loaded in the session. */
  loaded(): readonly ExtensionId[];
  extension(extensionId: ExtensionId): GuardedExtension | undefined;
}

/**
 * The library broadcasts every cookie change of the session as `cookies.onChanged`. The router's `sendEvent` is replaced so the
 * event goes, one extension at a time, only to the extensions with the `cookies` permission that may see the cookie.
 */
export function filterCookieEvents(router: { sendEvent: (target: string | undefined, eventName: string, ...args: unknown[]) => unknown }, deps: CookieEventDeps): void {
  const send = router.sendEvent.bind(router);
  router.sendEvent = (target, eventName, ...args) => {
    if (eventName !== 'cookies.onChanged') return send(target, eventName, ...args);
    const cookie = (args[0] as { cookie?: unknown } | undefined)?.cookie;
    for (const id of target === undefined ? deps.loaded() : [target]) {
      const extension = deps.extension(id);
      if (extension !== undefined && extension.permissions.includes('cookies') && cookieVisible(cookie, extension)) send(id, eventName, ...args);
    }
    return undefined;
  };
}
