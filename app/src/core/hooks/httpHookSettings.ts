import { closeSync, constants, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readRegularDescriptor } from '../profile/fsio';
import { approvalEntryTimeoutSeconds, type HookSettings } from './hookSettings';
import type { LoopbackEntryForm } from './hookSettingsView';
import { HTTP_HOOK_EVENTS, type HookEventName, type HookGrant } from './types';

/**
 * The launch side of the `http` hook transport (0043 section 4.1): which transport a session uses, the hook entries
 * of its settings file and the loopback entry of the CLI's Bash sandbox.
 */

/** One `http` hook entry of the settings file. The token is a literal header value: the file is 0600 and no argument holds it. */
export interface HttpHookEntry {
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
  /** Seconds. */
  readonly timeout: number;
}

/** Hook entries wait this long for the app, except a held `PermissionRequest` and `UserPromptSubmit`. */
export const HTTP_HOOK_TIMEOUT_SECONDS = 30;
export const USER_PROMPT_HOOK_TIMEOUT_SECONDS = 10;

/** The `http` hook entries of a session, one per event of `HTTP_HOOK_EVENTS`. No entry sets `onFailure`, so a failed receiver never blocks the user's work. */
export function httpHookEntries(grant: HookGrant, settings: Pick<HookSettings, 'approvalWaitMinutes'>): Partial<Record<HookEventName, HttpHookEntry>> {
  const entries: Partial<Record<HookEventName, HttpHookEntry>> = {};
  for (const event of HTTP_HOOK_EVENTS) {
    const timeout =
      event === 'PermissionRequest' ? approvalEntryTimeoutSeconds(settings) : event === 'UserPromptSubmit' ? USER_PROMPT_HOOK_TIMEOUT_SECONDS : HTTP_HOOK_TIMEOUT_SECONDS;
    entries[event] = { type: 'http', url: grant.url, headers: { Authorization: `Bearer ${grant.token}` }, timeout };
  }
  return entries;
}

/** How a session's hooks reach the app. Passed with the `HookTarget` to `AgentEnvironment.hookDelivery`. */
export interface HookRouting {
  readonly transport: 'http' | 'inbox-dir';
  /** The launch adds the loopback entry to the CLI's Bash sandbox allowed hosts. */
  readonly loopbackInSandbox: boolean;
}

export interface HookRoutingInput {
  readonly settings: Pick<HookSettings, 'transport' | 'bashSandboxLoopback'>;
  /** The session runs under the CLI's own Bash sandbox, from the profile or from the user's settings. */
  readonly bashSandbox: boolean;
  /** The app has an endpoint that serves the hook route. */
  readonly endpoint: boolean;
}

/**
 * `http` when the profile's transport is `http` and the session is not a Bash-sandbox session with
 * `bashSandboxLoopback` off; `inbox-dir` otherwise (0043 section 4.1). Without an endpoint every session uses `inbox-dir`.
 */
export function hookRouting(input: HookRoutingInput): HookRouting {
  if (!input.endpoint || input.settings.transport !== 'http') return { transport: 'inbox-dir', loopbackInSandbox: false };
  if (input.bashSandbox && !input.settings.bashSandboxLoopback) return { transport: 'inbox-dir', loopbackInSandbox: false };
  return { transport: 'http', loopbackInSandbox: input.bashSandbox };
}

/** The routing a `HookTarget` carries, or `inbox-dir` for a caller that names none. */
export function routingOf(target: object): HookRouting {
  const routing = target as Partial<HookRouting>;
  return routing.transport === 'http' ? { transport: 'http', loopbackInSandbox: routing.loopbackInSandbox === true } : { transport: 'inbox-dir', loopbackInSandbox: false };
}

/**
 * The form of the loopback entry, chosen once at build time from the real-CLI checks of 0046 decision 1
 * (`scripts/e2e-real-claude-hooks.mjs`, CLI 2.1.336, recorded in `docs/measurements/w-hooks.md`): with only
 * `127.0.0.1:<port>` allowed the hooks arrived with no prompt, a sandboxed command reached that port and no other
 * loopback port (through the sandbox proxy and by a direct connect), and with an empty list `localhost` was refused
 * too. `port` writes `127.0.0.1:<port>`; `host` would write `127.0.0.1`.
 */
export const LOOPBACK_ENTRY_FORM: LoopbackEntryForm = 'port';

/** The allowed-hosts entry that lets the hook URL through the Bash sandbox: the host and port of the app's listener in the port form. */
export function loopbackEntry(hookUrl: string, form: LoopbackEntryForm = LOOPBACK_ENTRY_FORM): string {
  const url = new URL(hookUrl);
  return form === 'port' ? `${url.hostname}:${url.port}` : url.hostname;
}

/** Far above any settings file: the launch reads it on the main thread. */
export const USER_SETTINGS_MAX_BYTES = 4 * 1024 * 1024;

/** Follows a link, since the file often lies among other dotfiles, and does not wait for a pipe that nobody writes to. */
function readSettings(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return JSON.parse(readRegularDescriptor(fd, USER_SETTINGS_MAX_BYTES).bytes.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

/**
 * The `sandbox` object of the user's own settings when it turns the Bash sandbox on, else undefined. Every launch
 * loads the user settings (`--setting-sources user`): `settings.json` in the profile's Claude directory, or in
 * `~/.claude` when the profile names none. A file that is missing, not JSON or above the size limit reads as no sandbox.
 */
export function readUserSandbox(claudeConfigDir: string | undefined, home: string = homedir()): Readonly<Record<string, unknown>> | undefined {
  let settings: unknown;
  try {
    settings = readSettings(join(claudeConfigDir ?? join(home, '.claude'), 'settings.json'));
  } catch {
    return undefined;
  }
  const sandbox = isRecord(settings) ? settings['sandbox'] : undefined;
  return isRecord(sandbox) && sandbox['enabled'] === true ? sandbox : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
