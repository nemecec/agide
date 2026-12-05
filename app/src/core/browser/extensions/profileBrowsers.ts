/**
 * The browsers on this Mac whose profiles Agide reads extensions from: Google Chrome, and Ardia, a Chromium browser that installs
 * extensions with Chromium's own installer and so keeps the same profile folders, version folders and records of the files.
 */

export const PROFILE_BROWSERS = ['chrome', 'ardia'] as const;

export type ProfileBrowser = (typeof PROFILE_BROWSERS)[number];

/** The kind of a stored row's source for a version folder of each browser. */
export type ProfileSourceKind = `${ProfileBrowser}_profile`;

/** A data folder of a browser: the folder that holds `Local State` and the profile folders. */
export interface BrowserRoot {
  readonly browser: ProfileBrowser;
  readonly dir: string;
}

/** The name of the browser as the user knows it. */
export const BROWSER_NAMES: Readonly<Record<ProfileBrowser, string>> = { chrome: 'Chrome', ardia: 'Ardia' };

const SOURCE_KINDS: Readonly<Record<ProfileBrowser, ProfileSourceKind>> = { chrome: 'chrome_profile', ardia: 'ardia_profile' };

export const sourceKindOf = (browser: ProfileBrowser): ProfileSourceKind => SOURCE_KINDS[browser];

export const browserOfSource = (kind: ProfileSourceKind): ProfileBrowser => (kind === 'ardia_profile' ? 'ardia' : 'chrome');
