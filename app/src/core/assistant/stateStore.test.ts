import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FileAssistantStateStore, MemoryAssistantStateStore, ASSISTANT_STATE_MAX_BYTES } from './stateStore';
import { DEFAULT_ASSISTANT_SETTINGS } from './types';
let dir: string;
let path: string;
const state = { enabled: true, settings: DEFAULT_ASSISTANT_SETTINGS };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'assistant-state-')); path = join(dir, 'assistant.json'); });
afterEach(() => { vi.restoreAllMocks(); chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
const read = () => new FileAssistantStateStore(path).get();
const unreadable = () => expect(read(), 'unreadable state is disabled with defaults').toEqual({ state: { ...state, enabled: false }, unreadable: true });
it('leaves a missing file absent and disabled', () => {
  expect(read(), 'missing state').toEqual({ state: { ...state, enabled: false }, unreadable: false });
  expect(() => statSync(path), 'read does not create a file').toThrow();
});
it.each(['{', 'null', '[]', JSON.stringify({ schema: 2, ...state }), JSON.stringify({ schema: 1, ...state, enabled: 'yes' })])('refuses invalid content %s', (text) => { writeFileSync(path, text); unreadable(); });
it('refuses a directory', () => { mkdirSync(path); unreadable(); });
it('refuses links including dangling links', () => {
  symlinkSync(join(dir, 'missing'), path); unreadable(); rmSync(path);
  writeFileSync(join(dir, 'target'), JSON.stringify({ schema: 1, ...state })); symlinkSync(join(dir, 'target'), path); unreadable();
});
it('refuses an oversized file', () => { writeFileSync(path, ' '.repeat(ASSISTANT_STATE_MAX_BYTES + 1)); unreadable(); });
it('refuses a file owned by another user', () => { new FileAssistantStateStore(path).set(state); const uid = process.getuid!(); vi.spyOn(process, 'getuid').mockReturnValue(uid + 1); unreadable(); });
it('refuses unreadable files and inaccessible parents', () => {
  new FileAssistantStateStore(path).set(state); chmodSync(path, 0); unreadable(); chmodSync(path, 0o600); chmodSync(dir, 0); unreadable();
});
it('round trips optional fields and writes mode 0600', () => {
  const store = new FileAssistantStateStore(path);
  for (const value of [state, { ...state, folderId: 'folder', leafId: 'leaf', sessionId: 'session', preferencesNoteId: 'note' }]) {
    store.set(value); expect(read(), 'state round trip').toEqual({ state: value, unreadable: false });
    expect(JSON.parse(readFileSync(path, 'utf8')), 'schema and fields').toEqual({ schema: 1, ...value });
    expect(statSync(path).mode & 0o777, 'private file').toBe(0o600);
  }
});
it('propagates write errors', () => { expect(() => new FileAssistantStateStore(join(dir, 'missing', 'state')).set(state), 'missing parent').toThrow(); });
it('keeps state in memory', () => { const store = new MemoryAssistantStateStore(); expect(store.get().state.enabled, 'off initially').toBe(false); store.set(state); expect(store.get(), 'stored state').toEqual({ state, unreadable: false }); });
