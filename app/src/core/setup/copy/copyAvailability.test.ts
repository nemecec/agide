import { existsSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { removeTempDirs } from '../../fixtures/tempTrees';
import { makeRig, write } from './copyFixtures';
import { nodeCopyFs } from './fsPort';
import { rewriteSettings } from './settingsFile';

afterEach(removeTempDirs);

it.each(['flock /tmp/lock -xc', 'tool -xe', 'MODE=fast flock /tmp/lock -xc', '! flock /tmp/lock -xc'])('lists command text after grouped options: %s', (prefix) => {
  for (const argument of ['/source/hooks/a.sh', '"/source/hooks/a.sh"']) {
    const text = JSON.stringify({ command: `${prefix} ${argument}` });
    const result = rewriteSettings(text, ['/source'], '/target space', true);
    expect(result.text).toBe(text);
    expect(result.hookPathsRewritten).toBe(0);
    expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
    expect(result.sourcePathReferencesLeft).toBe(1);
  }
});

it.each(['! test', 'MODE=fast test', '! MODE=fast test', 'MODE=fast OTHER=yes test', 'echo ready; ! test', 'echo ready && MODE=fast test', 'echo ready\n! test'])('moves compound file test paths after prefixes: %s', (prefix) => {
  const command = `${prefix} -f x -a -e "/source/hooks/a.sh"`;
  const result = rewriteSettings(JSON.stringify({ command }), ['/source'], '/target space', true);
  expect(JSON.parse(result.text)).toEqual({ command: `${prefix} -f x -a -e "/target space/hooks/a.sh"` });
  expect(result.sourcePathPlaces).toEqual([]);
});

it.each(['! bash -xe', 'MODE=fast bash --norc -e', '! MODE=fast /bin/bash -xe'])('moves a script path after shell flags: %s', (prefix) => {
  const result = rewriteSettings(JSON.stringify({ command: `${prefix} "/source/hooks/a.sh"` }), ['/source'], '/target space', true);
  expect(JSON.parse(result.text)).toEqual({ command: `${prefix} "/target space/hooks/a.sh"` });
  expect(result.sourcePathPlaces).toEqual([]);
});

it.each(['tool test -e', 'tool bash -e', 'test -f x; flock /tmp/lock -xc'])('keeps command-text rules when an earlier word names a file test or shell: %s', (prefix) => {
  const text = JSON.stringify({ command: `${prefix} "/source/hooks/a.sh"` });
  const result = rewriteSettings(text, ['/source'], '/target space', true);
  expect(result.text).toBe(text);
  expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
});

it.each(['bash -c', 'MODE=fast bash -c', '! bash -c', 'timeout 10 bash -cx', 'env bash -lc'])('keeps shell program text at a plain destination: %s', (prefix) => {
  const text = JSON.stringify({ command: `${prefix} /source/hooks/a.sh` });
  const result = rewriteSettings(text, ['/source'], '/target', true);
  expect(result.text).toBe(text);
  expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
});

it.each(['unreadable', 'oversized'])('skips %s settings and copies the selected content', (kind) => {
  const r = makeRig({ fs: { ...nodeCopyFs, readFile: (path) => kind === 'unreadable' && path.endsWith('settings.json') ? undefined : nodeCopyFs.readFile(path) } });
  if (kind === 'oversized') write(join(r.source, 'settings.json'), ' '.repeat(1024 * 1024 + 1));
  for (const replace of [false, true]) {
    expect(r.engine.preview({ source: r.source }).settings).toBeUndefined();
    const result = r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace });
    expect(result.copied).toEqual(['CLAUDE.md']);
    expect(result.skipped).toContainEqual({ path: 'settings.json', reason: 'unreadable' });
    expect(existsSync(join(r.target, 'settings.json'))).toBe(false);
  }
});

it('refuses settings that become readable without a successful preview', () => {
  let readable = false;
  const r = makeRig({ fs: { ...nodeCopyFs, readFile: (path) => !readable && path.endsWith('settings.json') ? undefined : nodeCopyFs.readFile(path) } });
  r.engine.preview({ source: r.source });
  readable = true;
  expect(() => r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace: false })).toThrow('environment names have not been previewed');
  expect(existsSync(join(r.target, 'settings.json'))).toBe(false);
  expect(existsSync(join(r.target, 'CLAUDE.md'))).toBe(false);
});

it.each(['', '{', '[]', 'null', '["/elsewhere/hooks/a.sh"]', '["/source-other/hooks/a.sh"]'])('copies non-object settings without a source path without manual advice: %j', (text) => {
  const r = makeRig();
  write(join(r.source, 'settings.json'), text);
  r.engine.preview({ source: r.source });
  const result = r.engine.apply({ source: r.source, items: ['settings.json'], mcpServers: [], replace: false });
  expect(readFileSync(join(r.target, 'settings.json'), 'utf8')).toBe(text);
  expect(result.sourcePathPlaces).toEqual([]);
  expect(result.sourcePathReferencesLeft).toBe(0);
});

it.each(['{ /source/hooks/a.sh', '["/source/hooks/a.sh"]'])('lists a source path in non-object settings: %s', (text) => {
  expect(rewriteSettings(text, ['/source'], '/target', true)).toEqual({ text, sourcePathPlaces: ['settings.json'], hookPathsRewritten: 0, sourcePathReferencesLeft: 1 });
});

it('keeps linked profile settings when replacement is selected', () => {
  const r = makeRig();
  const linked = join(r.root, 'linked-settings.json');
  write(linked, '{"kept":true}');
  write(join(r.target, 'placeholder'), '');
  symlinkSync(linked, join(r.target, 'settings.json'));
  r.engine.preview({ source: r.source });
  const result = r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace: true });
  expect(result.copied).toEqual(['CLAUDE.md']);
  expect(result.skipped).toContainEqual({ path: 'settings.json', reason: 'target-is-a-link' });
  expect(lstatSync(join(r.target, 'settings.json')).isSymbolicLink()).toBe(true);
  expect(readFileSync(linked, 'utf8')).toBe('{"kept":true}');
});


it.each(['bash run.sh -e', 'sh ./w.sh -xe', 'MODE=fast bash run.sh -e', 'PATH+=:/opt/test flock /tmp/l -c', '>/tmp/test flock /tmp/l -c', '> /tmp/test flock /tmp/l -c', '2>file flock /tmp/l -c'])('lists script command arguments: %s', (prefix) => {
  const text = JSON.stringify({ command: `${prefix} "/source/hooks/a.sh"` });
  expect(rewriteSettings(text, ['/source'], '/target space', true)).toMatchObject({ text, hookPathsRewritten: 0, sourcePathPlaces: ['settings.json.command'] });
});
it.each(['flock /tmp/l -c"/source/hooks/a.sh"', 'flock /tmp/l -xc"/source/hooks/a.sh"', "script -qc'/source/hooks/a.sh' /dev/null", 'script -c/source/hooks/a.sh'])('lists attached command text: %s', (command) => {
  const text = JSON.stringify({ command });
  expect(rewriteSettings(text, ['/source'], '/target space', true)).toMatchObject({ text, hookPathsRewritten: 0, sourcePathPlaces: ['settings.json.command'], sourcePathReferencesLeft: 1 });
});
it('gives no missing-file advice for retained profile settings', () => {
  const r = makeRig();
  write(join(r.target, 'settings.json'), '{}');
  r.engine.preview({ source: r.source });
  const result = r.engine.apply({ source: r.source, items: ['settings.json'], mcpServers: [], replace: false });
  expect(result.missingHookFiles).toEqual([]);
});
it.each(['n', 't', 'r', 'u000a'])('lists source references after JSON escapes: %s', (escape) => {
  const text = '{"command":"set -e' + String.fromCharCode(92) + escape + '/source/hooks/a.sh"';
  expect(rewriteSettings(text, ['/source'], '/target', true)).toMatchObject({ text, sourcePathPlaces: ['settings.json'], sourcePathReferencesLeft: 1 });
});
it('lists settings removed after preview', () => {
  const r = makeRig();
  r.engine.preview({ source: r.source });
  unlinkSync(join(r.source, 'settings.json'));
  const result = r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace: false });
  expect(result.skipped).toContainEqual({ path: 'settings.json', reason: 'missing-source' });
  expect(result.copied).toEqual(['CLAUDE.md']);
});
it('refuses settings that become unreadable after preview', () => {
  let readable = true;
  const r = makeRig({ fs: { ...nodeCopyFs, readFile: (path) => !readable && path.endsWith('settings.json') ? undefined : nodeCopyFs.readFile(path) } });
  r.engine.preview({ source: r.source });
  readable = false;
  expect(() => r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace: false })).toThrow('read again');
  expect(existsSync(join(r.target, 'CLAUDE.md'))).toBe(false);
});
