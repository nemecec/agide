import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildFixtureExtension, fixtureExtensionDir } from '../../../../e2e/fixtures/extensions/fixtureExtension';
import type { CatalogEntry } from './types';
import { extensionIdOfKey, refusalsOf, summarize } from './manifestRules';
import { manifestProblem } from './schemas';

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
const scratch = (): string => (dir = mkdtempSync(join(tmpdir(), 'fixture-extension-')));

const shipped = JSON.parse(readFileSync(join(fixtureExtensionDir(), 'manifest.json'), 'utf8')) as Record<string, unknown>;

describe('the fixture extension', () => {
  it('ships a manifest without a key, so no key of any kind is in the repository', () => {
    expect(shipped['key'], 'no key in the shipped manifest').toBeUndefined();
    expect(shipped['manifest_version'], 'manifest version').toBe(3);
    expect(manifestProblem(shipped), 'the manifest has the shape Agide reads').toBeUndefined();
  });

  it('is copied with a key generated for this copy, whose id follows the documented rule', () => {
    const first = buildFixtureExtension(scratch());
    const second = buildFixtureExtension(join(dir as string, 'second'));
    const manifest = JSON.parse(readFileSync(join(first.dir, 'manifest.json'), 'utf8')) as { key: string };
    expect(manifest.key, 'the copy carries the key').toBe(first.key);
    expect(extensionIdOfKey(first.key), 'the id of the key').toBe(first.id);
    expect(first.id, 'a new key per copy').not.toBe(second.id);
    expect(first.id, 'an id is 32 letters a to p').toMatch(/^[a-p]{32}$/);
  });

  it('copies every file of the fixture and changes only the manifest', () => {
    const built = buildFixtureExtension(scratch());
    expect(readdirSync(built.dir).sort(), 'the same files').toEqual(readdirSync(fixtureExtensionDir()).sort());
    expect(readFileSync(join(built.dir, 'content.js'), 'utf8'), 'the content script as shipped').toBe(readFileSync(join(fixtureExtensionDir(), 'content.js'), 'utf8'));
    const { key: _key, ...rest } = JSON.parse(readFileSync(join(built.dir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(rest, 'the manifest without the key').toEqual(shipped);
  });

  it('passes the manifest rules when the catalog names the id of the copy, and fails them for another id', () => {
    const built = buildFixtureExtension(scratch());
    const summary = summarize(JSON.parse(readFileSync(join(built.dir, 'manifest.json'), 'utf8')));
    const entry: CatalogEntry = { id: built.id, name: 'Agide Test Extension', defaultAllowHosts: ['localhost'], pageHosts: ['localhost'] };
    expect(refusalsOf(summary, entry), 'no rule is broken').toEqual([]);
    expect(refusalsOf(summary, { ...entry, id: 'a'.repeat(32) }).map((refusal) => refusal.rule), 'another id').toEqual(['id_mismatch']);
    expect(summary.permissions, 'the permissions the approval shows').toEqual(['activeTab', 'scripting']);
    expect(summary.hostPermissions, 'the hosts of the page').toEqual(['http://localhost/*', 'http://127.0.0.1/*']);
    expect(summary.popup, 'popup page').toBe('popup.html');
  });

  it('holds no literal that looks like a secret, and the fill value is derived at run time', () => {
    const popup = readFileSync(join(fixtureExtensionDir(), 'popup.js'), 'utf8');
    expect(popup.includes('crypto.subtle.digest'), 'the value is a hash').toBe(true);
    for (const name of readdirSync(fixtureExtensionDir()).filter((file) => /\.(js|html|json)$/.test(file))) {
      expect(readFileSync(join(fixtureExtensionDir(), name), 'utf8'), `${name} has no key or token`).not.toMatch(/-----BEGIN|MIIB[A-Za-z0-9+/]{20}|[A-Za-z0-9+/]{40,}={0,2}/);
    }
  });
});
