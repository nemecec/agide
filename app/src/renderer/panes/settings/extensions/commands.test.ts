// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { ExtensionCommandId } from '../../../../core/browser/extensions/commands';
import { installFakeApi } from '../../../testing/fakeApi';
import { ExtensionCommandError, extensionCommand, isConflict, messageOf } from './commands';

const CHANGED = 'The extension changed while the Dialog was open. Scan again.';
const ROLLBACK_CHANGED = 'The earlier version changed or is gone, so it is not restored.';
const INSTALLER_UNAVAILABLE = 'The installer cannot do this now.';
const SAVE_UNAVAILABLE = 'Agide could not save this change. Try again.';
const RELOAD_UNAVAILABLE = 'Agide could not reload the tabs. Try again.';

const failure = (code: string, message: string, details?: unknown) => ({ ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } });

async function errorOf(command: ExtensionCommandId, answer: unknown): Promise<ExtensionCommandError> {
  installFakeApi({ [command]: answer });
  const error = await extensionCommand(command, {}).catch((caught: unknown) => caught);
  expect(error, 'the command failed with a command error').toBeInstanceOf(ExtensionCommandError);
  return error as ExtensionCommandError;
}

describe('the answer of a command', () => {
  it('gives the value of an answer that worked', async () => {
    installFakeApi({ browser_extensions_scan: { candidates: [] } });
    expect(await extensionCommand('browser_extensions_scan'), 'the value').toEqual({ candidates: [] });
  });

  it('keeps the command, the code, the message and the reason of a failed answer', async () => {
    const error = await errorOf('browser_extension_approve', failure('failed', 'The version changed since it was shown.', { reason: 'conflict' }));
    expect(error.command, 'the command').toBe('browser_extension_approve');
    expect(error.code, 'the code').toBe('failed');
    expect(error.message, 'the message').toBe('The version changed since it was shown.');
    expect(error.reason, 'the reason of the details').toBe('conflict');
  });

  it.each([
    ['no details', undefined],
    ['details that are text', 'conflict'],
    ['details that are null', null],
    ['details without a reason', {}],
    ['a reason that is not text', { reason: 5 }],
  ])('has no reason for %s', async (_name, details) => {
    const error = await errorOf('browser_extension_rollback', { ok: false, error: { code: 'failed', message: 'It failed', details } });
    expect(error.reason, 'no reason').toBeUndefined();
  });
});

describe('a store conflict', () => {
  it('is a failed answer with the reason conflict', () => {
    expect(isConflict(new ExtensionCommandError('browser_extension_approve', 'failed', 'It changed', 'conflict')), 'the handler\'s shape of a conflict').toBe(true);
  });

  it.each([
    ['a refusal with the reason conflict', new ExtensionCommandError('browser_extension_approve', 'refused', 'No', 'conflict')],
    ['a failure with another reason', new ExtensionCommandError('browser_extension_approve', 'failed', 'No', 'unavailable')],
    ['a failure without a reason', new ExtensionCommandError('browser_extension_approve', 'failed', 'No')],
    ['an error that is not a command error', new Error('conflict')],
    ['a value that is not an error', 'conflict'],
  ])('is not %s', (_name, error) => {
    expect(isConflict(error), 'not a conflict').toBe(false);
  });
});

describe('the words of a failure', () => {
  it.each<ExtensionCommandId>(['browser_extension_import', 'browser_extension_approve', 'browser_extension_discard'])('says that the extension changed and asks for a new scan when %s meets a store conflict', (command) => {
    expect(messageOf(new ExtensionCommandError(command, 'failed', 'The version changed since it was shown; look at it again.', 'conflict')), 'the words of the Dialog').toBe(CHANGED);
  });

  it('says that the earlier version changed or is gone when a rollback meets a store conflict', () => {
    expect(messageOf(new ExtensionCommandError('browser_extension_rollback', 'failed', 'There is no previous version to roll back to.', 'conflict')), 'the words of the rollback').toBe(ROLLBACK_CHANGED);
  });

  it.each<ExtensionCommandId>(['browser_extensions_scan', 'browser_extension_import', 'browser_extension_approve', 'browser_extension_rollback', 'browser_extension_discard'])('says that the installer cannot do it now when %s finds it unavailable', (command) => {
    expect(messageOf(new ExtensionCommandError(command, 'failed', 'The handler\'s words', 'unavailable')), 'the words for an unavailable installer').toBe(INSTALLER_UNAVAILABLE);
  });

  it.each<ExtensionCommandId>(['browser_extension_set_services', 'browser_extension_set_hosts', 'browser_extension_remove'])('says that the change was not saved when %s finds the store unavailable', (command) => {
    expect(messageOf(new ExtensionCommandError(command, 'failed', 'The handler\'s words', 'unavailable')), 'the words for a change that was not saved').toBe(SAVE_UNAVAILABLE);
  });

  it('says that the tabs were not reloaded when a reload finds the window unavailable', () => {
    expect(messageOf(new ExtensionCommandError('browser_extension_reload_tabs', 'failed', 'The handler\'s words', 'unavailable')), 'the words for tabs that did not reload').toBe(RELOAD_UNAVAILABLE);
  });

  it('shows the handler\'s message for a command that has no words for an unavailable store', () => {
    expect(messageOf(new ExtensionCommandError('browser_extensions_state', 'failed', 'The state is not readable', 'unavailable')), 'the message of the handler').toBe('The state is not readable');
  });

  it('shows no unavailable text for a failure with another code, whatever the command', () => {
    expect(messageOf(new ExtensionCommandError('browser_extension_set_hosts', 'refused', 'The pattern is refused', 'unavailable')), 'the message of a refusal').toBe('The pattern is refused');
  });

  it.each([undefined, 'disk_full'])('shows the handler\'s message for a failure with the reason %s', (reason) => {
    expect(messageOf(new ExtensionCommandError('browser_extension_reload_tabs', 'failed', 'No tab could be reloaded', reason)), 'the message').toBe('No tab could be reloaded');
  });

  it.each(['refused', 'not_found', 'invalid_input'])('shows the handler\'s message for %s, whatever its reason', (code) => {
    for (const reason of ['conflict', 'unavailable', 'not_in_catalog']) {
      expect(messageOf(new ExtensionCommandError('browser_extension_set_services', code, 'The handler\'s words', reason)), `${code} with the reason ${reason}`).toBe('The handler\'s words');
    }
  });

  it('shows the message of any other error and the text of a value that is not an error', () => {
    expect(messageOf(new Error('No window')), 'an error').toBe('No window');
    expect(messageOf('No window'), 'a string').toBe('No window');
    expect(messageOf(42), 'a number').toBe('42');
  });
});
