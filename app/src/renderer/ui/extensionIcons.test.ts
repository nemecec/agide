import { describe, expect, it } from 'vitest';
import { EXTENSION_ICONS } from './icons';

describe('extension icons', () => {
  it('give every entry a glyph and a name for assistive technology', () => {
    for (const [key, spec] of Object.entries(EXTENSION_ICONS)) {
      expect(spec.icon, `"${key}" has a glyph`).toBeDefined();
      expect(spec.label.trim(), `"${key}" has a name`).not.toBe('');
    }
  });

  it('keep the names apart, so two meanings never read the same', () => {
    const labels = Object.values(EXTENSION_ICONS).map((spec) => spec.label);
    expect(new Set(labels).size, 'names are unique').toBe(labels.length);
  });

  it('draw a verified and an unverified extension with different shapes, so the state never rests on colour alone', () => {
    expect(EXTENSION_ICONS.verified.icon, 'verified and unverified share no glyph').not.toBe(EXTENSION_ICONS.unverified.icon);
  });

  it('cover the controls of the extensions section and the toolbar', () => {
    expect(Object.keys(EXTENSION_ICONS).sort(), 'the keys the interface asks for').toEqual(['allow', 'blocked', 'download', 'extension', 'find-in-chrome', 'reload-tabs', 'rollback', 'stale', 'unverified', 'update', 'verified']);
  });
});
