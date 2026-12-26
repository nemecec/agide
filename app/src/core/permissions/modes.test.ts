import { describe, expect, it } from 'vitest';
import type { ProviderCapabilities } from '../isolation/types';
import { DEFAULT_MODE_CHOICES, isLooser, MODE_ORDER, modeLabel, qualifiesForBypass } from './modes';

const capabilities = (filesystem: ProviderCapabilities['filesystem'], network: ProviderCapabilities['network']): ProviderCapabilities => ({ filesystem, network, login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' });

describe('the order of the modes', () => {
  it('is looser exactly for a mode further along the order', () => {
    MODE_ORDER.forEach((mode, i) => MODE_ORDER.forEach((than, j) => expect(isLooser(mode, than), `${mode} against ${than}`).toBe(i > j)));
  });

  it('counts a mode outside the order as looser than every mode', () => {
    for (const than of [...MODE_ORDER, 'yolo' as never]) expect(isLooser('yolo' as never, than), `against ${than}`).toBe(true);
    for (const mode of MODE_ORDER) expect(isLooser(mode, 'yolo' as never), `${mode} against an unknown mode`).toBe(true);
  });
});

describe('the modes offered', () => {
  it('leave bypass out of the profile defaults', () => {
    expect(DEFAULT_MODE_CHOICES, 'the choices of a profile').toEqual(['auto', 'default', 'acceptEdits', 'plan']);
  });

  it.each([
    ['enforced', 'allowlist', true],
    ['enforced', 'bash-allowlist', false],
    ['enforced', 'none', false],
    ['host-user', 'allowlist', false],
    ['host-user', 'none', false],
  ] as const)('files %s with network %s qualify for bypass: %s', (filesystem, network, offered) => {
    expect(qualifiesForBypass(capabilities(filesystem, network)), 'bypass').toBe(offered);
  });

  it('have their own label each, and an unknown mode shows its own name', () => {
    expect(MODE_ORDER.map((mode) => modeLabel(mode)), 'the labels').toEqual(['Plan first', 'Ask every time', 'Accept edits', 'Auto', 'Bypass']);
    expect(modeLabel('dontAsk'), 'a mode of the CLI the app does not offer').toBe('dontAsk');
  });
});
