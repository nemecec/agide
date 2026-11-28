import { describe, expect, it } from 'vitest';
import { defaultSettings, profileSettingsSchema } from '../profile/schemas';
import { DEFAULT_NOTES_SETTINGS, notesSettingsSchema, resolveNotesSettings } from './settings';

describe('notes settings', () => {
  it('reads absent keys as the defaults of the record', () => {
    expect(resolveNotesSettings(undefined), 'no settings').toEqual(DEFAULT_NOTES_SETTINGS);
    expect(DEFAULT_NOTES_SETTINGS.suggestFileAtChars, 'the suggestion size').toBe(3000);
    expect(DEFAULT_NOTES_SETTINGS.defaultObserve, 'new notes are readable by agents in the folder').toBe('on-demand');
    expect(DEFAULT_NOTES_SETTINGS.defaultAgentWrites, 'agent changes are asked about').toBe('review');
    expect(DEFAULT_NOTES_SETTINGS.recoveryDays, 'the recovery copy of a removed note').toBe(30);
    expect(DEFAULT_NOTES_SETTINGS.mounts.watch.live, 'live tier timings').toEqual({ debounceMs: 30, maxWaitMs: 150, reconcileSeconds: 30, walkSeconds: 30 });
    expect(DEFAULT_NOTES_SETTINGS.mounts.watch.relaxed, 'relaxed tier timings').toEqual({ debounceMs: 250, maxWaitMs: 2000, reconcileSeconds: 300, walkSeconds: 1800 });
  });

  it('keeps the keys a profile sets and fills the rest, also inside a tier', () => {
    const resolved = resolveNotesSettings({ revisionDays: 7, mounts: { watch: { liveMaxEntries: 500, live: { debounceMs: 50 } } } });
    expect(resolved.revisionDays, 'a set key').toBe(7);
    expect(resolved.suggestFileAtChars, 'an absent key').toBe(3000);
    expect(resolved.mounts.watch.liveMaxEntries, 'the live limit').toBe(500);
    expect(resolved.mounts.watch.live, 'one timing set, the others default').toEqual({ debounceMs: 50, maxWaitMs: 150, reconcileSeconds: 30, walkSeconds: 30 });
    expect(resolved.mounts.watch.relaxed, 'the other tier is untouched').toEqual(DEFAULT_NOTES_SETTINGS.mounts.watch.relaxed);
  });

  it('lifts the latest run of a batch to a raised debounce, so a setting cannot put it before the debounce', () => {
    const resolved = resolveNotesSettings({ mounts: { watch: { live: { debounceMs: 400 } } } });
    expect(resolved.mounts.watch.live.maxWaitMs, 'the default latest run of 150 ms is below the debounce').toBe(400);
  });

  it('bounds the timings so a setting cannot make the watcher a busy loop', () => {
    const watch = (key: string, value: number, tier = 'live') => notesSettingsSchema.safeParse({ mounts: { watch: { [tier]: { [key]: value } } } }).success;
    expect(watch('debounceMs', 9), 'debounce below 10 ms').toBe(false);
    expect(watch('debounceMs', 10), 'debounce of 10 ms').toBe(true);
    expect(watch('debounceMs', 5000), 'debounce of 5 seconds').toBe(true);
    expect(watch('debounceMs', 5001), 'debounce above 5 seconds').toBe(false);
    expect(watch('reconcileSeconds', 9, 'relaxed'), 'reconcile below 10 s').toBe(false);
    expect(watch('walkSeconds', 3601, 'relaxed'), 'walk above one hour').toBe(false);
    expect(watch('walkSeconds', 3600, 'relaxed'), 'walk of one hour').toBe(true);
    expect(notesSettingsSchema.safeParse({ mounts: { watch: { live: { debounceMs: 500, maxWaitMs: 100 } } } }).success, 'latest run before the debounce').toBe(false);
  });

  it('refuses unknown keys and values out of range', () => {
    expect(notesSettingsSchema.safeParse({ defaultObserve: 'live' }).success, 'an observation mode notes do not have').toBe(false);
    expect(notesSettingsSchema.safeParse({ defaultAgentWrites: 'append_only' }).success, 'the removed append-only mode').toBe(false);
    expect(notesSettingsSchema.safeParse({ extra: 1 }).success, 'an unknown key').toBe(false);
    expect(notesSettingsSchema.safeParse({ mounts: { maxFileBytes: 10 } }).success, 'a file limit below 1 KiB').toBe(false);
    expect(notesSettingsSchema.safeParse({ recoveryDays: 0 }).success, 'no recovery time').toBe(false);
  });

  it('is an optional section of the profile settings that refuses unknown keys', () => {
    const base = { ...defaultSettings({ isDefaultProfile: true, claudeConfigDir: '/x' }) } as Record<string, unknown>;
    expect(profileSettingsSchema.safeParse(base).success, 'a settings file without the section').toBe(true);
    expect(profileSettingsSchema.safeParse({ ...base, notes: { revisionDays: 30, mounts: { watch: { liveMaxEntries: 500 } } } }).success, 'a profile with notes settings').toBe(true);
    expect(profileSettingsSchema.safeParse({ ...base, notes: { revisions: 30 } }).success, 'an unknown key inside the section').toBe(false);
  });
});
