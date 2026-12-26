import { describe, expect, it } from 'vitest';
import type { ProviderId } from '../profile/types';
import { ACTION_CLASSES } from './classTable';
import { defaultPermissionSettings } from './defaults';
import { permissionOptions } from './options';

const settings = defaultPermissionSettings({ isDefaultProfile: true });

describe('the permission options of a profile', () => {
  it.each([
    ['local', false, true],
    ['fake', false, true],
    ['srt', true, false],
    ['container', false, false],
    ['openshell', false, false],
    ['ssh', false, false],
  ] as readonly (readonly [ProviderId, boolean, boolean])[])('on the provider %s: bypass offered %s, agents run as the user %s', (provider, bypass, runsAsUser) => {
    const options = permissionOptions(settings, provider);
    expect(options.bypassOffered, 'bypass offered').toBe(bypass);
    expect(options.modes.some((mode) => mode.id === 'bypassPermissions'), 'bypass among the modes').toBe(bypass);
    expect(options.runsAsUser, 'the sentence on running as the user').toBe(runsAsUser);
  });

  it('say of each mode what asks in it', () => {
    const sentences = Object.fromEntries(permissionOptions(settings, 'srt').modes.map((mode) => [mode.id, mode.sentence]));
    expect(sentences['auto'], 'auto').toContain('Outward actions such as pushes, comments and messages');
    expect(sentences['default'], 'ask every time').toBe('Every tool call asks before it runs.');
    expect(sentences['acceptEdits'], 'accept edits').toContain('other tool calls ask');
    expect(sentences['plan'], 'plan first').toContain('asks before it changes anything');
    expect(sentences['bypassPermissions'], 'bypass').toContain('Nothing asks, except outward actions that need a person');
  });

  it('list every action class with its default mode', () => {
    expect(permissionOptions(settings, 'local').classes, 'the classes').toEqual(ACTION_CLASSES.map(({ id, title, defaultMode }) => ({ id, title, defaultMode })));
    expect(permissionOptions(settings, 'local').settings, 'the settings').toBe(settings);
  });
});
