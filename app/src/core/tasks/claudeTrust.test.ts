import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeJsonPath, isFolderTrusted } from './claudeTrust';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'trust-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const config = (...paths: string[]): string => {
  const file = join(root, 'claude.json');
  writeFileSync(file, JSON.stringify({ projects: Object.fromEntries(paths.map((p) => [p, { hasTrustDialogAccepted: true }])) }));
  return file;
};

describe('login trust entries', () => {
  it('trusts a directory below a trusted ancestor', () => {
    const dir = join(root, 'a', 'b');
    mkdirSync(dir, { recursive: true });
    expect(isFolderTrusted(dir, config(root)), 'ancestor entry').toBe(true);
  });

  it('stops the walk at the git root', () => {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(isFolderTrusted(repo, config(root)), 'trusted parent of a git root').toBe(false);
    expect(isFolderTrusted(repo, config(repo)), 'entry for the git root').toBe(true);
  });

  it('treats a missing or unreadable file as no trust and an entry with false as untrusted', () => {
    expect(isFolderTrusted(root, join(root, 'missing.json')), 'missing file').toBe(false);
    const file = join(root, 'c.json');
    writeFileSync(file, JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: false } } }));
    expect(isFolderTrusted(root, file), 'declined entry').toBe(false);
  });

  it('reads the file in the profile configuration directory when one is set', () => {
    expect(claudeJsonPath({ CLAUDE_CONFIG_DIR: '/cfg' }), 'config dir').toBe(join('/cfg', '.claude.json'));
    expect(claudeJsonPath({ HOME: '/home/u' }), 'home').toBe(join('/home/u', '.claude.json'));
  });
});

it('reads the trusted folders of a file with a malformed byte and trusts no path that holds one', () => {
  const folder = join(root, 'caf\uFFFD');
  const other = join(root, 'plain');
  mkdirSync(folder);
  mkdirSync(other);
  const file = join(root, 'claude.json');
  const trusted = '{"hasTrustDialogAccepted":true}';
  writeFileSync(file, Buffer.concat([Buffer.from(`{"tip":"`), Buffer.from([0xff]), Buffer.from(`","projects":{${JSON.stringify(other)}:${trusted},"${root}/caf`), Buffer.from([0xe9]), Buffer.from(`":${trusted}}}`)]));
  expect(isFolderTrusted(other, file), 'an intact path').toBe(true);
  expect(isFolderTrusted(folder, file), 'a path that only looks the same').toBe(false);
});

it('refuses linked, oversized and directory trust files', () => {
  const file = config(root);
  const link = join(root, 'linked.json');
  symlinkSync(file, link);
  expect(isFolderTrusted(root, link)).toBe(false);
  expect(isFolderTrusted(root, root)).toBe(false);
  truncateSync(file, 16 * 1024 * 1024 + 1);
  expect(isFolderTrusted(root, file)).toBe(false);
});
