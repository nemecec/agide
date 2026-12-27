import { mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { removeTempDirs } from '../../fixtures/tempTrees';
import { makeRig, write } from './copyFixtures';

afterEach(removeTempDirs);

it('refuses a linked target without merging its contents', () => {
  const r = makeRig();
  mkdirSync(r.target, { recursive: true });
  const outside = join(r.home, 'outside.json');
  write(outside, JSON.stringify({ mcpServers: { plain: { command: 'outside' } } }));
  symlinkSync(outside, join(r.target, '.claude.json'));
  expect(r.engine.preview({ source: r.source }).mcpServers.find((server) => server.name === 'plain')?.existsInTarget).toBe(false);
  expect(() => r.engine.apply({ source: r.source, items: [], mcpServers: ['plain'], replace: true })).toThrow(/cannot be read/);
  expect(readFileSync(outside, 'utf8')).toContain('outside');
});

it('refuses a target with a malformed byte and leaves it alone', () => {
  const r = makeRig();
  const file = join(r.target, '.claude.json');
  const bytes = Buffer.from('{"tip":"\xff"}', 'latin1');
  mkdirSync(r.target, { recursive: true });
  writeFileSync(file, bytes);
  expect(() => r.engine.apply({ source: r.source, items: [], mcpServers: ['plain'], replace: true })).toThrow(/cannot be read/);
  expect(readFileSync(file), 'its bytes').toEqual(bytes);
});

it('merges into a regular target and refuses oversized targets', () => {
  const r = makeRig();
  write(join(r.target, '.claude.json'), '{"kept":true}');
  r.engine.apply({ source: r.source, items: [], mcpServers: ['plain'], replace: false });
  expect(JSON.parse(readFileSync(join(r.target, '.claude.json'), 'utf8'))).toMatchObject({ kept: true, mcpServers: { plain: { command: 'node' } } });
  truncateSync(join(r.target, '.claude.json'), 16 * 1024 * 1024 + 1);
  expect(() => r.engine.apply({ source: r.source, items: [], mcpServers: ['plain'], replace: true })).toThrow(/cannot be read/);
});
