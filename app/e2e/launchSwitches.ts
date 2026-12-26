import { _electron as electron } from '@playwright/test';

/**
 * Starts every app of the tests without Chromium's tasks of the lowest priority. A test starts with a new profile, for which
 * Electron stores its compiled preload scripts on a thread of background priority. On a busy machine that write has not
 * ended when the test closes the app, and the process waits for it.
 */
export function installLaunchSwitches(): void {
  const launch = electron.launch.bind(electron);
  electron.launch = (options) => launch({ ...options, args: ['--disable-best-effort-tasks', ...(options?.args ?? [])] });
}
