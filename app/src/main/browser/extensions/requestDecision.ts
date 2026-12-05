import { hostAllowed, isLoopbackHost } from '../../../core/browser/extensions/hostRules';
import type { ExtensionId, HostPattern } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';
import { NO_EXTENSIONS, type ExtensionRequestFacts, type ExtensionSessionHooks } from './hooks';

/** An extension loaded in a session, as the request decision sees it. */
export interface RequestExtension {
  readonly id: ExtensionId;
  readonly allowHosts: readonly HostPattern[];
}

export type RequestVerdict =
  | { readonly kind: 'not_extension' }
  | { readonly kind: 'allow'; readonly extensionId: ExtensionId }
  /** `host` is absent when the address has none that the URL parser reads. */
  | { readonly kind: 'block'; readonly extensionId: ExtensionId; readonly host?: string };

const EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})(?:\/|$)/;

/** The id of `chrome-extension://<id>` or of an address below it; undefined for anything else. */
export function extensionIdOfOrigin(value: string | undefined): ExtensionId | undefined {
  return value === undefined ? undefined : EXTENSION_ORIGIN.exec(value)?.[1];
}

/**
 * The extension a request belongs to: an extension frame inside a tab (checked before the tab policy), a worker or offscreen
 * document (its initiator, and no tab), or a popup or extension window (the address of its contents). A content script's request
 * carries the page's origin and is the page's.
 */
export function extensionOf(facts: ExtensionRequestFacts): ExtensionId | undefined {
  return extensionIdOfOrigin(facts.frameOrigin) ?? (facts.fromTab ? undefined : extensionIdOfOrigin(facts.initiatorOrigin)) ?? extensionIdOfOrigin(facts.contentsUrl);
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The network allowlist of an extension. A request of an extension may reach loopback hosts and the hosts of that extension's
 * list; an extension that is not enabled in the session reaches nothing. Every other request goes to the tab policy.
 */
export function decideExtensionRequest(facts: ExtensionRequestFacts, enabled: readonly RequestExtension[]): RequestVerdict {
  const extensionId = extensionOf(facts);
  if (extensionId === undefined) return { kind: 'not_extension' };
  const host = hostOf(facts.url);
  if (host === undefined || host === '') return { kind: 'block', extensionId };
  if (isLoopbackHost(host)) return { kind: 'allow', extensionId };
  const allowHosts = enabled.find((extension) => extension.id === extensionId)?.allowHosts ?? [];
  return hostAllowed(host, allowHosts) ? { kind: 'allow', extensionId } : { kind: 'block', extensionId, host };
}

export interface BlockedHostLogDeps {
  /** Counts the request in the blocked-host table. */
  record(extensionId: ExtensionId, service: ServiceId, host: string): void;
  /** The `browser.extension_host_blocked` event. */
  announce(extensionId: ExtensionId, service: ServiceId, host: string): void;
  now(): number;
}

const ANNOUNCE_EVERY_MS = 60_000;

/** Counts every blocked request by host and announces each extension, service and host at most once a minute. */
export class BlockedHostLog {
  private readonly announcedAt = new Map<string, number>();

  constructor(private readonly deps: BlockedHostLogDeps) {}

  blocked(extensionId: ExtensionId, service: ServiceId, host: string): void {
    try {
      this.deps.record(extensionId, service, host);
    } catch (error) {
      console.error('could not record a blocked extension request:', error instanceof Error ? error.message : String(error));
    }
    const key = `${extensionId} ${service} ${host}`;
    const now = this.deps.now();
    const last = this.announcedAt.get(key);
    if (last !== undefined && now - last < ANNOUNCE_EVERY_MS) return;
    this.announcedAt.set(key, now);
    try {
      this.deps.announce(extensionId, service, host);
    } catch {
      // The table holds the count; the event only tells an open settings screen.
    }
  }
}

/**
 * The hooks of the shutdown: the extensions stay loaded in their sessions until the views are disposed, so every request that
 * belongs to an extension is blocked from the moment the module disposes; page requests go to the tab policy.
 */
export const SHUTDOWN_HOOKS: ExtensionSessionHooks = Object.freeze({
  ...NO_EXTENSIONS,
  request: (_service: ServiceId, facts: ExtensionRequestFacts) => (extensionOf(facts) === undefined ? ('not_extension' as const) : ('block' as const)),
});
