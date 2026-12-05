import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryExtensionStore } from '../../../core/browser/extensions/InMemoryExtensionStore';
import { extensionIdOfKey } from '../../../core/browser/extensions/manifestRules';
import { fileTreeHash, folderTreeHash } from '../../../core/browser/extensions/treeHash';
import { RunCatalog } from './extensionState';
import { importDirectory } from './importDirectory';

let root: string;
let source: string;
let dataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agide-import-dir-'));
  source = join(root, 'source');
  dataDir = join(root, 'data');
  mkdirSync(join(source, '_locales', 'en'), { recursive: true });
  mkdirSync(join(source, '_metadata'), { recursive: true });
  mkdirSync(dataDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const key = (): string => generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

function writeExtension(manifest: Record<string, unknown>): string {
  const text = JSON.stringify(manifest);
  writeFileSync(join(source, 'manifest.json'), text);
  writeFileSync(join(source, 'background.js'), '// worker\n');
  writeFileSync(join(source, 'background.js.map'), '{}');
  writeFileSync(join(source, '_metadata', 'verified_contents.json'), '[]');
  writeFileSync(join(source, '_locales', 'en', 'messages.json'), JSON.stringify({ extName: { message: 'Localized name' } }));
  return text;
}

const deps = (catalog = new RunCatalog(), store = new InMemoryExtensionStore()) => ({ dataDir, catalog, store, now: () => new Date('2026-12-01T00:00:00.000Z') });

describe('importing a directory through the test seam', () => {
  it('copies the folder under the store layout, records it pending and adds the id to the run catalog', async () => {
    const publicKey = key();
    const text = writeExtension({ manifest_version: 3, name: '__MSG_extName__', default_locale: 'en', version: '1.2.0', key: publicKey, permissions: ['storage'] });
    const id = extensionIdOfKey(publicKey)!;
    const d = deps();
    const row = await importDirectory(source, d);
    const copied = ['_locales/en/messages.json', 'background.js', 'manifest.json'];
    const roots = copied.map((path) => ({ path, root: fileTreeHash(readFileSync(join(source, path))) }));
    expect(row, 'the recorded row').toMatchObject({
      extensionId: id,
      version: '1.2.0',
      name: 'Localized name',
      source: { kind: 'directory' },
      verification: 'none',
      state: 'pending',
      treeHash: folderTreeHash(roots),
      manifestSha256: createHash('sha256').update(text).digest('hex'),
      importedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(row.dir, 'the folder name of the store').toBe(`browser-extensions/${id}/1.2.0-${row.treeHash.slice(0, 12)}`);
    expect(readdirSync(join(dataDir, row.dir), { recursive: true }).map(String).sort(), 'source maps and _metadata are left out').toEqual(['_locales', '_locales/en', '_locales/en/messages.json', 'background.js', 'manifest.json']);
    expect(row.bytes, 'the bytes of the copied files').toBe(copied.reduce((sum, path) => sum + readFileSync(join(source, path)).length, 0));
    expect(d.store.pending(id)?.treeHash, 'the store holds it').toBe(row.treeHash);
    expect(d.catalog.get(id), 'a run catalog entry without hosts').toEqual({ id, name: 'Localized name', defaultAllowHosts: [], pageHosts: [] });
  });

  it('answers the recorded row when the same folder is imported again', async () => {
    writeExtension({ manifest_version: 3, name: 'Plain', version: '1.0', key: key() });
    const d = deps();
    const first = await importDirectory(source, d);
    expect(await importDirectory(source, d), 'the same row').toEqual(first);
    expect(d.store.list().length, 'one row').toBe(1);
  });

  it('records a copy that breaks a manifest rule as refused, with the reasons', async () => {
    writeExtension({ manifest_version: 3, name: 'Native', version: '1.0', key: key(), permissions: ['nativeMessaging'] });
    const row = await importDirectory(source, deps());
    expect(row.state, 'refused').toBe('refused');
    expect(row.refusal, 'the reason').toContain('nativeMessaging');
  });

  it('refuses a folder without a key, a manifest that is not JSON and a link in the folder', async () => {
    writeExtension({ manifest_version: 3, name: 'No key', version: '1.0' });
    await expect(importDirectory(source, deps()), 'no key').rejects.toMatchObject({ code: 'invalid_input' });
    writeFileSync(join(source, 'manifest.json'), '{');
    await expect(importDirectory(source, deps()), 'not JSON').rejects.toMatchObject({ code: 'invalid_input' });
    writeExtension({ manifest_version: 3, name: 'Link', version: '1.0', key: key() });
    symlinkSync(join(source, 'background.js'), join(source, 'link.js'));
    await expect(importDirectory(source, deps()), 'a link').rejects.toMatchObject({ code: 'refused' });
    expect(readdirSync(dataDir), 'nothing stays in the store').toEqual([]);
  });
});
