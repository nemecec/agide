import { _electron as electron } from '@playwright/test';

/** An argument of a test whose app runs the tasks of the lowest priority, as the app of a user does. The app does not see it. */
export const RUN_BEST_EFFORT_TASKS = '--run-best-effort-tasks';

/**
 * Starts the apps of the tests without Chromium's tasks of the lowest priority. A test starts with a new profile, for which
 * Electron stores its compiled preload scripts on a thread of background priority. On a busy machine that write has not
 * ended when the test closes the app, and the process waits for it. `quitFiles.spec.ts` runs its app with those tasks.
 */
export function installLaunchSwitches(): void {
  const launch = electron.launch.bind(electron);
  electron.launch = (options) => {
    const args = options?.args ?? [];
    const switches = args.includes(RUN_BEST_EFFORT_TASKS) ? [] : ['--disable-best-effort-tasks'];
    return launch({ ...options, args: [...switches, ...args.filter((arg) => arg !== RUN_BEST_EFFORT_TASKS)] });
  };
}
