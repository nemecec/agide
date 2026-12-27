import { useSyncExternalStore } from 'react';
import type { GithubLoginProgress, SetupStatus } from '../../../core/setup/types';
import { api } from '../../api';

/**
 * The setup status of the window, kept in one place. It is read once with `setup_status` when the window starts
 * (`startSetup`), kept current by `setup.changed`, and the progress of the in-app GitHub sign-in is kept from
 * `setup.github_login`, so a view that mounts later still shows a sign-in that is running.
 */
interface Snapshot {
  readonly status: SetupStatus | undefined;
  readonly github: GithubLoginProgress | undefined;
}

let snapshot: Snapshot = { status: undefined, github: undefined };
let stopEvents: (() => void) | undefined;
let started = false;
let statusTicket = 0;
const listeners = new Set<() => void>();

const publish = (next: Partial<Snapshot>): void => {
  snapshot = { ...snapshot, ...next };
  for (const listener of [...listeners]) listener();
};

/** Reads the status from the main process and keeps it. Views call it after an action that the status events do not announce. */
export async function refreshSetup(): Promise<SetupStatus | undefined> {
  const ticket = ++statusTicket;
  const result = await api().invoke<SetupStatus>('setup_status', {});
  if (!result.ok) return undefined;
  if (ticket === statusTicket) publish({ status: result.value });
  return result.value;
}

/** Takes a status that a command answered, such as the result of a check. */
export const applySetupStatus = (status: SetupStatus): void => {
  statusTicket += 1;
  publish({ status });
};

/** Takes the progress of the GitHub sign-in that `setup_github_login_start` answered. */
export const applyGithubProgress = (github: GithubLoginProgress): void => publish({ github });

/**
 * The one early read of the window: it subscribes to the setup events and calls `setup_status` once. The first call after the
 * main process seeded the setup makes it focus the first open step, unless a node got the focus before. Calling it again does nothing.
 */
export function startSetup(): void {
  if (started) return;
  started = true;
  stopEvents = api().subscribe((event) => {
    if (event.type === 'setup.changed') applySetupStatus(event.status);
    else if (event.type === 'setup.github_login') {
      const { type: _type, ...progress } = event;
      publish({ github: progress });
    }
  });
  void refreshSetup();
}

/** Forgets everything and stops listening: for tests, which install a new fake API each time. */
export function resetSetupStore(): void {
  statusTicket += 1;
  stopEvents?.();
  stopEvents = undefined;
  started = false;
  snapshot = { status: undefined, github: undefined };
  publish({});
}

const subscribe = (listener: () => void): (() => void) => {
  startSetup();
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

const read = (): Snapshot => snapshot;

/** The status of the profile's setup, undefined until the first answer. */
export function useSetupStatus(): SetupStatus | undefined {
  return useSyncExternalStore(subscribe, read).status;
}

/** The latest progress of the in-app GitHub sign-in of this window. */
export function useGithubProgress(): GithubLoginProgress | undefined {
  return useSyncExternalStore(subscribe, read).github;
}
