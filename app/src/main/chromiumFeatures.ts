import type { CommandLine } from 'electron';

/**
 * Chromium features that the app runs without.
 *
 * `DIPS` detects bounce trackers. It keeps a database of visited sites in the profile, which Chromium opens and closes on a
 * thread of background priority, and the end of the process waits for that thread. While other programs use the
 * disk, this takes seconds or minutes, in which the window is gone and the process holds the lock of the profile.
 *
 * Chromium deletes the data of bounce trackers only where third-party cookies are blocked. The app allows them, so it loses no
 * deletion; a change that blocks them has to turn the feature on again.
 */
const DISABLED_FEATURES: readonly string[] = ['DIPS'];

/**
 * Adds the features to the ones the command line disables, because a switch given again replaces its value. Chromium reads
 * the switch once the main script has run, so the call comes before the app is ready.
 */
export function disableFeatures(commandLine: Pick<CommandLine, 'getSwitchValue' | 'appendSwitch'>): void {
  const given = commandLine.getSwitchValue('disable-features').split(',').filter((name) => name !== '');
  commandLine.appendSwitch('disable-features', [...new Set([...given, ...DISABLED_FEATURES])].join(','));
}
