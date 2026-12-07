import type { GithubLoginProgress } from '../../../core/setup/types';

/** The one address the "Open GitHub" button opens. */
export const GITHUB_DEVICE_URL = 'https://github.com/login/device';

/**
 * Whether the address that gh printed is the device page of GitHub, exactly: scheme, host, port and path, with no user, query or
 * fragment. The text comes from a child process, so anything else is shown as text and gets no button.
 */
export function isGithubDeviceUrl(address: string | undefined): boolean {
  if (address === undefined) return false;
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && parsed.host === 'github.com' && parsed.pathname === '/login/device' && parsed.search === '' && parsed.hash === '' && parsed.username === '' && parsed.password === '';
}

/** The sign-in is running and its code can be entered. */
export const isWaiting = (progress: GithubLoginProgress | undefined): progress is GithubLoginProgress & { readonly code: string } => progress?.state === 'waiting' && typeof progress.code === 'string';

/** gh runs and has not printed a code yet: the sign-in cannot be entered, and it can be cancelled. */
export const isStartingWithoutCode = (progress: GithubLoginProgress | undefined): boolean => progress?.state === 'waiting' && typeof progress.code !== 'string';
