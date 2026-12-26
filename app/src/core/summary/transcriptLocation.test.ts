import { projectFolderOf } from '../session/projectFolder';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { locateTranscript } from './transcriptLocation';

const root = mkdtempSync(join(tmpdir(), 'agide-summary-location-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = join(root, 'claude');
mkdirSync(join(config, 'projects', '-some-project'), { recursive: true });
mkdirSync(join(config, 'projects', '-other-project'), { recursive: true });
writeFileSync(join(config, 'projects', '-other-project', 'abc-123.jsonl'), '{}\n');

describe('locateTranscript', () => {
  it('finds the transcript in the project directory that holds it and returns its real path', () => {
    const found = locateTranscript(config, 'abc-123');
    expect(found?.endsWith(join('-other-project', 'abc-123.jsonl')), 'the file of the session').toBe(true);
  });

  it('returns undefined for a session without a file and for a configuration directory without projects', () => {
    expect(locateTranscript(config, 'unknown-session'), 'no file').toBeUndefined();
    expect(locateTranscript(join(root, 'nowhere'), 'abc-123'), 'no projects directory').toBeUndefined();
  });

  it('never puts a session id with path characters into a path, also where the file lies inside the projects directory', () => {
    writeFileSync(join(root, 'escape.jsonl'), '{}\n');
    mkdirSync(join(config, 'projects', '-some-project', 'nested'), { recursive: true });
    writeFileSync(join(config, 'projects', '-some-project', 'nested', 'inside.jsonl'), '{}\n');
    writeFileSync(join(config, 'projects', '-some-project', 'with space.jsonl'), '{}\n');
    for (const id of ['../../../escape', 'nested/inside', 'with space', '', 'x'.repeat(65)]) expect(locateTranscript(config, id), `the id ${JSON.stringify(id)} is refused`).toBeUndefined();
  });

  it('does not follow a link that leaves the projects directory', () => {
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, '{}\n');
    symlinkSync(outside, join(config, 'projects', '-some-project', 'linked.jsonl'));
    expect(locateTranscript(config, 'linked'), 'a link to a file outside is refused').toBeUndefined();
  });
});

it('refuses linked projects and accepts a linked Claude directory', () => {
  const linkedConfig = join(root, 'linked-config');
  symlinkSync(config, linkedConfig);
  expect(locateTranscript(linkedConfig, 'abc-123')).toBeDefined();
  const otherConfig = join(root, 'other-config');
  mkdirSync(otherConfig);
  symlinkSync(join(config, 'projects'), join(otherConfig, 'projects'));
  expect(locateTranscript(otherConfig, 'abc-123')).toBeUndefined();
});

it('prefers the checked direct hit and falls back for a moved session', () => {
  const cwd = mkdtempSync(join(root, 'work-'));
  const known = join(config, 'projects', projectFolderOf(realpathSync(cwd)));
  mkdirSync(known);
  writeFileSync(join(known, 'abc-123.jsonl'), '{}');
  expect(locateTranscript(config, 'abc-123', cwd), 'known directory wins over another matching file').toBe(realpathSync(join(known, 'abc-123.jsonl')));
  expect(locateTranscript(config, 'abc-123', join(root, 'gone'))?.endsWith('abc-123.jsonl'), 'moved sessions use the search').toBe(true);
  symlinkSync(join(config, 'projects', '-other-project', 'abc-123.jsonl'), join(known, 'direct-link.jsonl'));
  expect(locateTranscript(config, 'direct-link', cwd), 'direct hits reject even internal symlinks').toBeUndefined();
});
