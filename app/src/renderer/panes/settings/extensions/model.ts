import { hostAllowed, parseHostPattern } from '../../../../core/browser/extensions/hostRules';
import { compareVersions, type AddedKind, type AddedPermission } from '../../../../core/browser/extensions/permissionRules';
import { BROWSER_NAMES, browserOfSource, type ProfileBrowser } from '../../../../core/browser/extensions/profileBrowsers';
import type { ExtensionSource, ExtensionStatus, ExtensionVersion, HostPattern, ImportCandidate, PermissionSummary, Verification } from '../../../../core/browser/extensions/types';
import type { ServiceId } from '../../../../core/browser/types';
import type { ExtensionIconKind, Tone } from '../../../ui/icons';
import { plainText } from '../../browser/extensions/cleanText';

export const SERVICES: readonly { readonly id: ServiceId; readonly label: string }[] = [
  { id: 'web', label: 'Web' },
  { id: 'github', label: 'GitHub' },
  { id: 'jira', label: 'Jira' },
  { id: 'notion', label: 'Notion' },
  { id: 'slack', label: 'Slack' },
  { id: 'discord', label: 'Discord' },
];

export const serviceLabel = (service: ServiceId): string => SERVICES.find((entry) => entry.id === service)?.label ?? service;

const ADDED_WORDS: Readonly<Record<AddedKind, (value: string) => string>> = {
  permission: (value) => `Permission: ${value}`,
  optional_permission: (value) => `Optional permission: ${value}`,
  host: (value) => `Access to ${value}`,
  content_script: (value) => `Runs on pages that match ${value}`,
};

/** The words next to the tick of an added permission. The value is the extension's own text, shown without control or format characters. */
export const addedText = (added: AddedPermission): string => ADDED_WORDS[added.kind](plainText(added.value));

export interface VerificationView {
  readonly label: string;
  readonly tone: Extract<Tone, 'success' | 'danger'>;
  readonly icon: ExtensionIconKind;
}

const VERIFICATION: Readonly<Record<Verification, VerificationView>> = {
  webstore_signature: { label: 'Signed by the Chrome Web Store', tone: 'success', icon: 'verified' },
  tree_hashes: { label: 'No Web Store signature', tone: 'danger', icon: 'unverified' },
  none: { label: 'Not verified', tone: 'danger', icon: 'unverified' },
};

export const verificationOf = (verification: Verification): VerificationView => VERIFICATION[verification];

const UNSIGNED_NOTICES: Readonly<Partial<Record<Verification, string>>> = {
  tree_hashes: 'The browser\'s record of these files has no Web Store signature, so the files cannot be tied to the Chrome Web Store.',
  none: 'The browser left no record of these files, so Agide cannot check them.',
};

/**
 * The danger notice of a copy that is not tied to the Chrome Web Store, and nothing for a signed copy. Every Web Store install carries a
 * signed entry, so a record without one belongs to a folder that did not come from the store or was changed; the Dialog asks for a second
 * confirmation for such a copy.
 */
export const unsignedNotice = (verification: Verification): string | undefined => UNSIGNED_NOTICES[verification];

/** The name of a browser profile: its display name when there is one, else its folder; the browser's own text, shown without control or format characters. */
export const profileLabel = (profileName: string | undefined, profileFolder: string): string => plainText(profileName ?? '') || plainText(profileFolder);

/** A profile as the user knows it, such as "Chrome profile Work" or "Ardia profile Profile 2". */
export const profileText = (browser: ProfileBrowser, profileName: string | undefined, profileFolder: string): string => `${BROWSER_NAMES[browser]} profile ${profileLabel(profileName, profileFolder)}`;

export function sourceText(source: ExtensionSource, profileName?: string): string {
  return source.kind === 'directory' ? 'from a folder' : `from ${profileText(browserOfSource(source.kind), profileName, source.profile)}`;
}

/** A size in decimal units, as the record writes sizes: 1 KB is 1,000 bytes and 1 MB is 1,000,000. */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** A date such as "21 Nov 2026", in UTC so the day does not depend on the zone of the machine. */
export function dateText(iso: string): string {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return iso;
  return time.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** A day and time of day such as "21 Nov, 09:30" in the given zone, by default the machine's. */
export function whenText(iso: string, timeZone?: string): string {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return iso;
  return time.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, ...(timeZone === undefined ? {} : { timeZone }) });
}

const EVERY_PAGE = new Set(['<all_urls>', '*://*/*', 'http://*/*', 'https://*/*']);

/** What the extension can do, as the lines of the import Dialog. */
export function capabilityLines(version: ExtensionVersion, allowHosts: readonly HostPattern[]): string[] {
  const { hostPermissions, contentScriptMatches } = version.permissions;
  const pages = [...new Set([...hostPermissions, ...contentScriptMatches])];
  const lines: string[] = [];
  if (pages.some((pattern) => EVERY_PAGE.has(pattern))) lines.push('Reads and changes every page of the services where you turn it on');
  else if (pages.length > 0) lines.push(`Reads and changes pages that match ${pages.map(plainText).join(', ')}`);
  lines.push(allowHosts.length > 0 ? `Talks to these servers: ${allowHosts.join(', ')}` : 'Talks to no server, because the list of allowed servers is empty');
  lines.push('Cannot start programs on your Mac (native messaging is off)', 'No unlock with Touch ID');
  return lines;
}

/** Every line of what the manifest asks for, as the Disclosure of the import Dialog lists it; the extension's own words, shown without control or format characters. */
export function detailLines(permissions: PermissionSummary): string[] {
  const shared = [...new Set(permissions.webAccessible.flatMap((entry) => entry.matches))];
  return [
    ...permissions.permissions,
    ...permissions.optionalPermissions.map((name) => `${name} (optional)`),
    ...permissions.hostPermissions,
    ...permissions.contentScriptMatches,
    ...shared.map((pattern) => `Pages that match ${pattern} can load files of the extension`),
    ...permissions.commands.map((name) => `Keyboard command: ${name}`),
    ...(permissions.popup === undefined ? [] : [`Popup: ${permissions.popup}`]),
  ].map(plainText);
}

/** The newest candidate for the extension that is newer than its approved version. */
export function newerCandidate(approved: ExtensionVersion | null, candidates: readonly ImportCandidate[]): ImportCandidate | undefined {
  if (approved === null) return undefined;
  let newest: ImportCandidate | undefined;
  for (const candidate of candidates) {
    if (candidate.extensionId !== approved.extensionId || compareVersions(candidate.version, approved.version) <= 0) continue;
    if (newest === undefined || compareVersions(candidate.version, newest.version) > 0) newest = candidate;
  }
  return newest;
}

export interface Offer {
  readonly version: string;
  readonly browser: ProfileBrowser;
  readonly profileFolder: string;
  readonly profileName?: string;
}

/** The newer version on offer: what the host recorded or what a scan of the browsers found, whichever is newer. */
export function offerOf(status: ExtensionStatus, candidates: readonly ImportCandidate[]): Offer | undefined {
  const recorded = status.update;
  const found = newerCandidate(status.approved, candidates.filter((candidate) => candidate.extensionId === status.extensionId));
  if (found !== undefined && (recorded === null || compareVersions(found.version, recorded.version) > 0)) {
    return { version: found.version, browser: found.browser, profileFolder: found.profileFolder, ...(found.profileName === undefined ? {} : { profileName: found.profileName }) };
  }
  if (recorded === null) return undefined;
  const { source } = recorded;
  return { version: recorded.version, browser: browserOfSource(source.kind), profileFolder: source.profile, ...(source.profileName === undefined ? {} : { profileName: source.profileName }) };
}

/** The state command lists every catalog extension; the section shows those with a version that was imported: approved, waiting, kept for a rollback or changed on disk. */
export const isImported = (status: ExtensionStatus): boolean => status.approved !== null || status.pending !== null || status.previous !== null || status.changedOnDisk;

/** The candidates that are not the approved or the earlier version of their extension already: an import of one of those changes nothing. */
export function visibleCandidates(candidates: readonly ImportCandidate[], heldVersions: readonly ExtensionVersion[]): ImportCandidate[] {
  return candidates.filter((candidate) => !heldVersions.some((version) => version.extensionId === candidate.extensionId && version.version === candidate.version));
}

/** The most servers a list may hold; the contract refuses a longer list. */
export const ALLOWED_SERVER_LIMIT = 100;

export type HostEdit = { readonly ok: true; readonly hosts: HostPattern[] } | { readonly ok: false; readonly message: string };

/** The list with the typed pattern added in its canonical spelling, or the reason it cannot be. */
export function addHost(current: readonly HostPattern[], text: string): HostEdit {
  const typed = text.trim();
  if (typed === '') return { ok: false, message: 'Type a host name' };
  const parsed = parseHostPattern(typed);
  if (!parsed.ok) return { ok: false, message: parsed.reason };
  if (current.includes(parsed.pattern)) return { ok: false, message: `${parsed.pattern} is in the list already` };
  if (current.length >= ALLOWED_SERVER_LIMIT) return { ok: false, message: `The list holds ${ALLOWED_SERVER_LIMIT} servers at most; remove one first` };
  return { ok: true, hosts: [...current, parsed.pattern] };
}

export const removeHost = (current: readonly HostPattern[], pattern: HostPattern): HostPattern[] => current.filter((entry) => entry !== pattern);

/** The pattern that allows exactly the host of a blocked request, or `undefined` when the host is not one a pattern can name. */
export function allowHostText(host: string): HostPattern | undefined {
  const parsed = parseHostPattern(host);
  return parsed.ok ? parsed.pattern : undefined;
}

/** Whether a blocked host gets an Allow button: a pattern can name it and the list does not allow it yet. */
export const offersAllow = (host: string, allowHosts: readonly HostPattern[]): boolean => allowHostText(host) !== undefined && !hostAllowed(host, allowHosts);
