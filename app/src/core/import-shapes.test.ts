import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root: string;
let script: string;
let measurements: string;
let out: string;
let preload: string;
let log: string;
let foreign: string;
let grow: string | undefined;
let race: string | undefined;
let raceAt: string | undefined;
let outputMask: number | undefined;

interface Access {
  method: string;
  route: string;
  path?: string;
  id?: string;
  flags?: number;
  bytes?: number;
}

function accesses(): Access[] {
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Access);
}

function identity(path: string) {
  const stat = fs.lstatSync(path);
  return stat.dev + ':' + stat.ino;
}

function expectPrivate(paths: string[]) {
  const ids = new Map(paths.map(path => [identity(path), basename(path)]));
  const names = new Set(paths.map(path => basename(path)));
  for (const access of accesses()) {
    if (access.path) {
      const name = basename(access.path);
      expect(names.has(name), `${access.route} matched protected basename for ${name}`).toBe(false);
    }
    if (access.id) {
      const name = ids.get(access.id);
      expect(name, `${access.route} matched protected identity for ${name} (${access.id})`).toBeUndefined();
    }
  }
}

function write(path: string, value: string | Buffer) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, value);
}

function transcript(folder: string, id: string, ...records: unknown[]) {
  const path = join(folder, 'projects', 'project', id + '.jsonl');
  write(path, records.map(record => JSON.stringify(record)).join('\n'));
  return path;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'import-shapes-')));
  script = join(root, 'repo', 'app', 'scripts', 'import-shapes.mjs');
  measurements = join(root, 'repo', 'docs', 'measurements');
  out = join(measurements, 'import-shapes.md');
  log = join(root, 'opens');
  preload = join(root, 'preload.mjs');
  foreign = randomUUID() + '.jsonl';
  grow = undefined;
  race = undefined;
  raceAt = undefined;
  outputMask = undefined;
  fs.mkdirSync(measurements, { recursive: true });
  const source = resolve(import.meta.dirname, '../../scripts/import-shapes.mjs');
  write(script, fs.readFileSync(source, 'utf8'));
  write(log, '');
  write(preload, String.raw`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, resolve } from 'node:path';
    import { fileURLToPath } from 'node:url';
    const log = fs.openSync(process.env.SHAPE_OPEN_LOG, 'a');
    const lstat = fs.lstatSync;
    const fstat = fs.fstatSync;
    const id = stat => stat && stat.dev + ':' + stat.ino;
    const note = event => fs.writeSync(log, JSON.stringify(event) + '\n');
    const names = new Map();
    if (process.env.SHAPE_RACE_AT === 'fixed clocks') {
      globalThis.Date = class extends Date { constructor() { super(0); } };
      Object.defineProperty(performance, 'now', { value: () => 0 });
    }
    if (process.env.SHAPE_UMASK) {
      const savedMask = process.umask(Number(process.env.SHAPE_UMASK));
      process.once('exit', () => process.umask(savedMask));
    }
    const identityFault = process.env.SHAPE_RACE_AT?.startsWith('temporary ');
    let accountLookedUp = false;
    if (['denied account entry', 'account denied after lookup'].includes(process.env.SHAPE_RACE_AT)) {
      const chdir = process.chdir;
      process.chdir = function (path) {
        if (resolve(path) === process.env.SHAPE_RACE && (accountLookedUp || process.env.SHAPE_RACE_AT === 'denied account entry')) {
          throw Object.assign(Error(), { code: 'EACCES' });
        }
        chdir.call(this, path);
      };
    }
    const isTemporary = path => path && basename(path).startsWith('.import-shapes-');
    const unlink = fs.unlinkSync;
    fs.unlinkSync = function (path) {
      if (identityFault) return note({ method: 'unlink', route: 'fs.unlinkSync', path: resolve(path) });
      return unlink.call(this, path);
    };
    let seenAtListing = false;
    let outputChecked = false;
    let raceOpens = 0;
    function opened(fd, path, route) {
      names.set(fd, path);
      note({ method: 'opened', path, route, id: id(fstat(fd)) });
    }
    function race(path, at) {
      if (path !== process.env.SHAPE_RACE || at !== process.env.SHAPE_RACE_AT) return;
      delete process.env.SHAPE_RACE;
      if (at.startsWith('vanish')) fs.renameSync(path, path + '.gone');
      else fs.linkSync(path, path + '.alias');
    }
    const writeFile = fs.writeFileSync;
    fs.writeFileSync = function (fd, ...args) {
      if (process.env.SHAPE_RACE_AT === 'root replaced during write' && typeof fd === 'number') {
        const target = process.env.SHAPE_RACE;
        fs.renameSync(target, target + '.gone');
        fs.mkdirSync(target);
      }
      if ((process.env.SHAPE_RACE_AT === 'full output' || identityFault) && typeof fd === 'number') {
        fs.writeSync(fd, 'partial');
        throw Object.assign(Error(), { code: 'ENOSPC' });
      }
      return writeFile.call(this, fd, ...args);
    };
    for (const [object, methods] of [
      [fs, ['open', 'read', 'readFile', 'openSync', 'readFileSync', 'readSync', 'createReadStream', 'opendir', 'opendirSync', 'readdir', 'readdirSync']],
      [fs.promises, ['open', 'readFile', 'opendir', 'readdir']],
    ]) {
      for (const method of methods) {
        const original = object[method];
        const route = (object === fs ? 'fs.' : 'fs.promises.') + method;
        object[method] = function (arg, ...args) {
          const fd = typeof arg === 'number' ? arg : arg?.fd ?? (method === 'createReadStream' ? args[0]?.fd : undefined);
          const path = fd !== undefined ? names.get(fd) : resolve(arg instanceof URL ? fileURLToPath(arg) : String(arg));
          const stat = fd !== undefined ? fstat(fd) : fs.statSync(path, { throwIfNoEntry: false });
          const event = { method, route, path, id: id(stat), flags: method === 'openSync' ? args[0] : undefined };
          note(event);
          if (path === process.env.SHAPE_RACE && method === 'openSync') {
            if (process.env.SHAPE_RACE_AT === 'unreadable') throw Object.assign(Error(), { code: 'EACCES' });
            raceOpens++;
            if (raceOpens === 2) race(path, 'vanish at census');
            race(path, 'vanish');
          }
          if (method === 'opendirSync' && path === process.env.SHAPE_RACE && process.env.SHAPE_RACE_AT === 'denied directory') {
            throw Object.assign(Error(), { code: 'EACCES' });
          }
          if (method === 'open' && object === fs) {
            const callback = args.pop();
            args.push(function (error, fd) {
              if (!error) opened(fd, path, route);
              callback.call(this, error, fd);
            });
          }
          const result = original.call(this, arg, ...args);
          if (method === 'openSync') {
            opened(result, path, route);
            race(path, 'after open');
          }
          if (method === 'open' && object === fs.promises) {
            return result.then(handle => { opened(handle.fd, path, route); return handle; });
          }
          if (method === 'createReadStream') result.once('open', fd => opened(fd, path, route));
          if (method === 'readSync') {
            note({ method: 'bytes', route, path, bytes: result });
            if (path === process.env.SHAPE_GROW) {
              delete process.env.SHAPE_GROW;
              fs.appendFileSync(path, '\n{"type":"user"}');
            }
          }
          if (method === 'opendirSync') {
            const read = result.readSync.bind(result);
            result.readSync = () => {
              if (path === process.env.SHAPE_RACE && process.env.SHAPE_RACE_AT === 'loop during listing') {
                throw Object.assign(Error(), { code: 'ELOOP' });
              }
              const entry = read();
              if (entry) note({ method: 'directory entry', route, path });
              const target = process.env.SHAPE_RACE;
              const at = process.env.SHAPE_RACE_AT;
              if (entry?.isDirectory() && resolve(path, entry.name) === target && at?.startsWith('listed child')) {
                fs.renameSync(target, target + '.gone');
                if (at === 'listed child becomes file') fs.writeFileSync(target, '');
                if (at === 'listed child becomes link') fs.symlinkSync(target + '.gone', target);
                delete process.env.SHAPE_RACE;
              }
              return entry;
            };
          }
          return result;
        };
      }
    }
    fs.lstatSync = function (path, ...args) {
      const absolute = resolve(path);
      const target = process.env.SHAPE_RACE;
      const at = process.env.SHAPE_RACE_AT;
      if (absolute === process.env.SHAPE_OUTPUT) outputChecked = true;
      if (target && absolute === process.env.SHAPE_OUTPUT && at?.startsWith('validated root')) {
        fs.renameSync(target, target + '.gone');
        if (at === 'validated root replaced') fs.mkdirSync(target);
        if (at === 'validated root linked') fs.symlinkSync(target + '.gone', target);
        delete process.env.SHAPE_RACE;
      }
      if (absolute === process.env.SHAPE_RACE && process.env.SHAPE_RACE_AT === 'before open') {
        if (seenAtListing) race(absolute, 'before open');
        seenAtListing = true;
      }
      if (absolute === process.env.SHAPE_RACE) {
        race(absolute, 'vanish directory');
        if (process.env.SHAPE_RACE_AT === 'replaced directory') {
          fs.renameSync(absolute, absolute + '.gone');
          fs.writeFileSync(absolute, '');
          delete process.env.SHAPE_RACE;
        }
      }
      const stat = lstat.call(this, path, ...args);
      if (target && absolute === resolve(target, 'claude-code-sessions') && stat) accountLookedUp = true;
      if (stat && absolute === process.env.SHAPE_RACE && ['disappear after lookup', 'replace after lookup'].includes(process.env.SHAPE_RACE_AT)) {
        fs.renameSync(absolute, absolute + '.gone');
        if (process.env.SHAPE_RACE_AT === 'replace after lookup') fs.renameSync(absolute + '.replacement', absolute);
        delete process.env.SHAPE_RACE;
      }
      if (stat && identityFault && isTemporary(path)) {
        if (process.env.SHAPE_RACE_AT === 'temporary device') stat.dev++;
        else stat.ino++;
      }
      if (stat && basename(path) === process.env.SHAPE_FOREIGN) stat.uid += 1;
      return stat;
    };
    fs.fstatSync = function (fd, ...args) {
      if (process.env.SHAPE_RACE_AT === 'temporary fstat' && isTemporary(names.get(fd))) {
        throw Object.assign(Error(), { code: 'EIO' });
      }
      const stat = fstat.call(this, fd, ...args);
      if (names.get(fd) === process.env.SHAPE_RACE) {
        if (outputChecked && process.env.SHAPE_RACE_AT === 'root descriptor inode') stat.ino++;
        if (outputChecked && process.env.SHAPE_RACE_AT === 'root descriptor device') stat.dev++;
        if (process.env.SHAPE_RACE_AT === 'descriptor owner') stat.uid += 1;
        if (process.env.SHAPE_RACE_AT === 'descriptor inode') stat.ino += 1;
        if (process.env.SHAPE_RACE_AT === 'descriptor device') stat.dev += 1;
        if (process.env.SHAPE_RACE_AT === 'descriptor kind') stat.isFile = () => false;
      }
      return stat;
    };
    syncBuiltinESMExports();
  `);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(...args: string[]) {
  return spawnSync(process.execPath, ['--import', preload, script, ...args], {
    cwd: root, encoding: 'utf8', timeout: 15_000,
    env: { HOME: root, SHAPE_OPEN_LOG: log, SHAPE_FOREIGN: foreign, SHAPE_GROW: grow, SHAPE_RACE: race, SHAPE_RACE_AT: raceAt,
      SHAPE_UMASK: outputMask?.toString(), SHAPE_OUTPUT: out },
  });
}

function report(...args: string[]) {
  const result = run(...args);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return fs.readFileSync(out, 'utf8');
}

it('reports structural keys at known depths and keeps values and private files out of the report', () => {
  const folder = join(root, '.claude');
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 20);
  const marker = 'marker' + digest;
  const dynamic = 'key' + digest;
  const email = digest + '@' + 'example.invalid';
  const path = join(root, digest);
  const accountFiles = [join(root, '.claude.json'), join(folder, '.claude.json'), join(folder, '.credentials.json'), join(root, 'desk', 'config.json')];
  for (const file of accountFiles) write(file, marker);
  const file = transcript(folder, randomUUID(),
    { type: 'user', [email]: path, [path]: email, message: { role: marker, content: [
      { type: 'tool_result', [dynamic]: marker, content: { [dynamic]: { message: { [dynamic]: marker } } } },
      { [dynamic]: marker },
    ] } },
    { type: email, [path]: marker },
  );
  fs.appendFileSync(file, '\n' + marker);
  write(join(dirname(file), foreign), JSON.stringify({ type: 'ForeignFile' }));
  const linked = join(dirname(file), randomUUID() + '.jsonl');
  const outside = join(root, 'outside');
  write(outside, JSON.stringify({ type: 'LinkedFile' }));
  fs.symlinkSync(outside, linked);
  fs.symlinkSync(outside, join(dirname(file), 'ignored-link'));
  fs.symlinkSync(folder, join(root, 'alias'));
  const fifo = join(dirname(file), randomUUID() + '.jsonl');
  const madeFifo = spawnSync('mkfifo', [fifo]).status === 0;
  const result = report('--claude-folder', folder, '--desktop', join(root, 'desk'));
  expect(result).toContain('| Links skipped | 2 |');
  expect(result).toContain('| Invalid lines | 1 |');
  expect(result).toContain('| `<other type>` | 1 |');
  expect(result).toContain('| `user` | `<other key>` | 7 |');
  expect(result).toContain('| `user` | `role` | 1 |');
  for (const privateText of [marker, dynamic, email, path, root, 'ForeignFile', 'LinkedFile']) expect(result).not.toContain(privateText);
  const opens = accesses();
  expectPrivate(accountFiles);
  for (const name of [outside, linked, join(dirname(file), foreign), ...(madeFifo ? [fifo] : [])]) {
    expect(opens.some(access => access.path === name)).toBe(false);
  }
  const flags = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const reads = opens.filter(access => access.method === 'openSync' && access.path === file);
  expect(reads.length).toBeGreaterThan(0);
  for (const read of reads) expect(Number(read.flags) & flags).toBe(flags);
});

it('measures all transcript copies, joins desktop ids to the largest copy and counts calls once per session', () => {
  const cli = join(root, 'cli');
  const parent = join(root, 'parent');
  const desktop = join(root, 'desktop');
  const current = randomUUID();
  const prior = randomUUID();
  const newest = transcript(cli, current, { type: 'pr-link' }, { type: 'summary' }, { type: 'ai-title' }, {
    type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Bash', input: { command: 'gh pr create --draft' } },
      { type: 'tool_use', name: 'Bash', input: { command: 'gh pr create' } },
      { type: 'tool_use', name: 'mcp__github__create_pull_request' },
    ] },
  });
  const earlier = transcript(join(parent, 'first'), prior, { type: 'pr-link' }, {
    type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo "gh pr create"' } }] },
  });
  transcript(join(parent, 'second'), current, { type: 'ai-title' });
  fs.mkdirSync(join(parent, 'other'));
  const empty = randomUUID();
  transcript(cli, empty);
  write(join(dirname(newest), 'agents', randomUUID() + '.jsonl'), '{"type":"Subagent"}');
  write(join(dirname(newest), 'helper.jsonl'), '{"type":"HelperFile"}');
  const org = join(desktop, 'claude-code-sessions', randomUUID(), 'org');
  write(join(org, 'local_a.json'), JSON.stringify({ cliSessionId: current, priorCliSessionIds: [prior, randomUUID()], isArchived: true }));
  write(join(org, 'local_b.json'), JSON.stringify({ cliSessionId: empty }));
  write(join(org, 'local_c.json'), JSON.stringify({ cliSessionId: randomUUID(), isArchived: true }));
  write(join(org, 'local_large.json'), ' '.repeat(1024 * 1024 + 1));
  out = join(measurements, 'probe.md');
  write(out, 'previous contents');
  const result = report('--parent', parent, '--desktop', desktop, '--claude-folder', cli, '--out', out);
  expect(fs.readdirSync(measurements)).toEqual(['probe.md']);
  for (const value of ['previous contents', current, prior, 'Subagent', 'HelperFile', 'claude-folder #4']) expect(result).not.toContain(value);
  for (const row of [
    'parent #1 | 2', 'Transcripts | 4', 'Unique sessions | 3', 'ai-title, summary | 1', 'none | 2',
    'pr-link sessions | 2', 'gh pr create | 1', 'Create pull request tool | 1',
    'Archived | 2 | 1 | 0 | 1', 'Empty | 2 | 1 | 1 | 0', 'Oversized desktop files | 1',
    'current | present | ' + fs.statSync(newest).size,
    'prior 1 | present | ' + fs.statSync(earlier).size,
    'prior 2 | missing | —',
  ]) expect(result).toContain('| ' + row + ' |');
  for (const label of ['claude-folder #1', 'parent #1', 'Discovery', 'Head and tail']) expect(result).toContain(label);
});

it('measures complete lines and widens the title window up to the byte limit', () => {
  const folder = join(root, 'cli');
  const kib = 1024;
  const line = JSON.stringify({ type: 'padding', text: 'z'.repeat(64 * kib) }) + '\n';
  const title = '{"type":"custom-title"}\n';
  for (const repetitions of [2, 10, 70]) {
    const file = transcript(folder, randomUUID());
    write(file, title + line.repeat(repetitions));
  }
  const bad = transcript(folder, randomUUID());
  write(bad, JSON.stringify({ type: 'TooLong', text: 'x'.repeat(1024 * kib) }) + '\n{"type":"pr-link"}');
  const result = report('--claude-folder', folder);
  expect(result).not.toContain('TooLong');
  for (const row of ['Oversized lines | 1', '512 KiB | 1 | 4 | 25.0%', '1 MiB | 1 | 4 | 25.0%',
    'custom-title | 3 | 0 | 0', 'pr-link | 0 | 0 | 1']) expect(result).toContain('| ' + row + ' |');
});

it('prints usage and rejects output outside measurements or through a link', () => {
  const bare = run();
  expect(bare.status).toBe(1);
  expect(bare.stderr + bare.stdout).toContain('Usage:');
  const folder = join(root, 'cli');
  transcript(folder, randomUUID());
  const outside = join(root, 'outside.md');
  write(outside, 'untouched');
  const single = join(root, 'single.md');
  const fresh = join(root, 'fresh.md');
  write(single, 'preserve');
  for (const path of [fresh, single]) {
    expect(run('--claude-folder', folder, '--out', path).status).toBe(1);
    expect(fs.existsSync(fresh)).toBe(false);
    expect(fs.readFileSync(single, 'utf8')).toBe('preserve');
  }
  const alias = join(measurements, 'alias');
  fs.symlinkSync(root, alias);
  const linkedFile = join(measurements, 'linked.md');
  fs.symlinkSync(outside, linkedFile);
  const hardLink = join(measurements, 'hard.md');
  fs.linkSync(outside, hardLink);
  for (const path of [outside, join(alias, 'outside.md'), linkedFile, hardLink]) {
    expect(run('--claude-folder', folder, '--out', path).status).toBe(1);
    expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
  }
});

it('counts titles at the exact tail boundary and keeps tail reads within the cap', () => {
  const folder = join(root, 'cli');
  const kib = 1024;
  const title = '{"type":"summary"}\n';
  const file = transcript(folder, randomUUID());
  write(file, 'x'.repeat(300 * kib - 1) + '\n' + title + 'z'.repeat(512 * kib - title.length));
  const other = join(root, 'other');
  const large = transcript(other, randomUUID());
  write(large, 'x'.repeat(5 * 1024 * kib));
  const result = report('--claude-folder', folder, other);
  expect(result).toContain('| 512 KiB | 1 | 2 | 50.0% |');
  const census = Number(result.match(/\| Full record census \| [\d.]+ \| (\d+) \|/)?.[1]);
  expect(census).toBe(fs.statSync(file).size + fs.statSync(large).size);
  const capped = report('--claude-folder', other);
  const readBytes = Number(capped.match(/\| Head and tail \| [\d.]+ \| (\d+) \|/)?.[1]);
  expect(readBytes).toBe((256 + 4096) * kib + 1);
});

it('preserves a transcript when it is also requested as the report', () => {
  const folder = join(measurements, 'cli');
  const path = transcript(folder, randomUUID(), { type: 'user' });
  const result = run('--claude-folder', folder, '--out', path);
  expect(result.status).toBe(1);
  expect(fs.readFileSync(path, 'utf8')).toBe('{"type":"user"}');
});

it('reads the discovered bytes of a transcript that grows between passes', () => {
  const folder = join(root, 'cli');
  const file = transcript(folder, randomUUID(), { type: 'user' });
  const discovered = fs.statSync(file).size;
  grow = file;
  const result = report('--claude-folder', folder);
  expect(fs.readFileSync(file, 'utf8').split('\n')).toEqual(['{"type":"user"}', '{"type":"user"}']);
  expect(result).toContain('| `user` | 1 |');
  expect(Number(result.match(/\| Full record census \| [\d.]+ \| (\d+) \|/)?.[1])).toBe(discovered);
});

it('skips a transcript with another name before opening it', () => {
  const folder = join(root, 'cli');
  const path = transcript(folder, randomUUID(), { type: 'pr-link' });
  fs.linkSync(path, join(root, 'second-name'));
  const result = report('--claude-folder', folder);
  expect(result).toContain('| Hard-linked input files skipped | 1 |');
  expect(result).toContain('| Transcripts | 0 |');
  expect(result).not.toContain('| `pr-link` | 1 |');
  expectPrivate([path]);
});

it('refuses protected file identities under transcript and desktop names', () => {
  const cli = join(root, 'cli');
  const desktop = join(root, 'desktop');
  const dir = dirname(transcript(cli, randomUUID()));
  const org = join(desktop, 'claude-code-sessions', randomUUID(), 'org');
  fs.mkdirSync(org, { recursive: true });
  const protectedFiles = [join(cli, '.claude.json'), join(cli, '.credentials.json'), join(desktop, 'config.json')];
  for (const [i, name] of protectedFiles.entries()) {
    write(name, '{"type":"summary"}');
    fs.linkSync(name, i === 2 ? join(org, 'local_copy.json') : join(dir, randomUUID() + '.jsonl'));
  }
  const result = report('--claude-folder', cli, '--desktop', desktop);
  expectPrivate(protectedFiles);
  expect(result).toContain('| Hard-linked input files skipped | 3 |');
});

it.each(['before open', 'after open', 'descriptor owner', 'descriptor kind', 'descriptor device', 'descriptor inode'])(
  'checks the input identity %s', at => {
    const cli = join(root, 'cli');
    race = transcript(cli, randomUUID(), { type: 'summary' });
    raceAt = at;
    const result = report('--claude-folder', cli);
    const events = accesses().filter(access => access.path === race);
    expect(events.filter(access => access.method === 'readSync')).toHaveLength(0);
    if (at === 'before open') expect(events.filter(access => access.method === 'openSync')).toHaveLength(0);
    expect(result).toContain(at.endsWith('open') ? '| Hard-linked input files skipped | 1 |' : '| Vanished or unreadable files | 1 |');
    expect(result).toContain('Scan incomplete');
  },
);

it('prints qualifying unfamiliar names only on standard output when requested', () => {
  const cli = join(root, 'cli');
  const uuid = 'a' + randomUUID().slice(1);
  const encoded = createHash('sha256').update(root).digest('base64url');
  const opaque = createHash('sha256').update(root).digest('hex');
  const manyWords = 'one_two_three_four_five';
  const bad = [manyWords, 'SchemaSampleType', 'schemaSampleField', uuid, encoded, opaque, 'sample123456', 'private-project'];
  const common = { type: 'assistant', format_hint: true, [uuid]: true, [encoded]: true, [opaque]: true,
    sample123456: true, [manyWords]: true, schemaSampleField: true, message: { content: [
      { type: 'text', schemaSampleField: true, text: root },
      { type: 'new_block', unknown_block_field: true },
      { type: 'tool_result', content: { hidden_word: 1, role: 1 } },
    ] } };
  transcript(cli, randomUUID(), ...Array.from({ length: 5 }, (_, i) => ({ ...common, single_file: true, ...(i === 0 ? { few_hits: true } : {}) })),
    { type: 'SchemaSampleType', 'private-project': true }, { type: 'extra_kind' }, { type: 'extra_kind' });
  transcript(cli, randomUUID(), ...Array.from({ length: 3 }, () => ({ ...common, type: 'assistant', few_hits: true })),
    ...Array.from({ length: 3 }, () => ({ type: 'extra_kind' })));
  const result = report('--claude-folder', cli);
  expect(result).not.toContain('Unfamiliar names to review');
  const flagged = run('--show-unfamiliar', '--claude-folder', cli);
  expect(flagged.status, flagged.stderr).toBe(0);
  expect(flagged.stderr).toBe('');
  expect(flagged.stdout).toMatch(/from the input.*must not be committed/i);
  const flaggedReport = fs.readFileSync(out, 'utf8');
  for (const word of ['format_hint', 'new_block', 'extra_kind']) {
    expect(flagged.stdout).toContain(word);
    expect(result + flaggedReport).not.toContain(word);
  }
  for (const word of [...bad, 'single_file', 'few_hits', 'hidden_word', 'unknown_block_field']) {
    expect(result + flaggedReport + flagged.stdout).not.toContain(word);
  }
  expect(result).not.toContain('| `assistant` | `role`');
  expect(result).toContain('| `<other type>` | 6 |');
  expect(result).toContain('| `<other type>` | 8 |');
  expect(result).toContain('| `assistant` | `<other key>`');
});

it('measures the first title hit and actual bytes on the aligned two MiB fixture', () => {
  const cli = join(root, 'cli');
  const size = 2 * 1024 * 1024;
  const tail = 512 * 1024;
  const title = '{"type":"ai-title"}\n';
  const path = transcript(cli, randomUUID());
  write(path, 'x'.repeat(size - tail - 1) + '\n' + title + 'z'.repeat(tail - title.length));
  const result = report('--claude-folder', cli);
  const measured = Number(result.match(/\| Head and tail \| [\d.]+ \| (\d+) \|/)?.[1]);
  const actual = accesses().filter(access => access.method === 'bytes' && access.path === path)
    .reduce((sum, access) => sum + Number(access.bytes), 0);
  expect(measured).toBe(256 * 1024 + tail + 1);
  expect(actual).toBe(measured + size);
  expect(result).toContain('| 512 KiB | 1 | 1 | 100.0% |');
  expect(result).toContain('| 1 MiB | 0 | 1 | 0.0% |');
  write(path, 'x'.repeat(size - tail) + title + 'z'.repeat(tail - title.length));
  const partial = report('--claude-folder', cli);
  expect(partial).toContain('| 512 KiB | 0 | 1 | 0.0% |');
});

it('counts creation once for either signal and recognizes shell assignments and substitutions', () => {
  const cli = join(root, 'cli');
  const bash = (command: string) => ({ type: 'tool_use', name: 'Bash', input: { command } });
  const tool = { type: 'tool_use', name: 'mcp__github__create_pull_request' };
  const samples = [
    [bash('FOO=bar gh pr create --draft'), tool], [bash('value=$(gh pr create --draft)')],
    [bash('echo "$(gh pr create --draft)"')], [tool],
    [bash("echo '$(gh pr create)'"), bash('echo gh pr create'), bash('echo $(echo info) gh pr create'), bash('echo "FOO=bar gh pr create"')],
  ];
  for (const content of samples) transcript(cli, randomUUID(), { type: 'pr-link' }, { type: 'assistant', message: { content } });
  const result = report('--claude-folder', cli);
  for (const row of ['pr-link sessions | 5', 'pr-link plus creation | 4', 'gh pr create | 3', 'Create pull request tool | 2']) {
    expect(result).toContain('| ' + row + ' |');
  }
});

it('uses current and prior user records as evidence of desktop emptiness', () => {
  const cli = join(root, 'cli');
  const desktop = join(root, 'desktop');
  const org = join(desktop, 'claude-code-sessions', randomUUID(), 'org');
  const prior = randomUUID();
  transcript(cli, prior, { type: 'user' });
  const zero = randomUUID();
  transcript(cli, zero);
  const empty = randomUUID();
  transcript(cli, empty, { type: 'summary' });
  for (const [i, [current, ids]] of [[randomUUID(), [prior]], [zero, [prior]], [empty, []], [randomUUID(), []]].entries()) {
    write(join(org, 'local_' + i + '.json'), JSON.stringify({ cliSessionId: current, priorCliSessionIds: ids }));
  }
  const result = report('--claude-folder', cli, '--desktop', desktop);
  expect(result).toContain('| All desktop sessions | 4 | 1 | 1 | 2 |');
  expect(result).toContain('| Empty | 1 | 1 | 0 | 0 |');
});

it('streams project entries within one discovery budget per parent', () => {
  const parent = join(root, 'parent');
  const cli = join(parent, 'group', 'account');
  for (let i = 0; i < 50; i++) transcript(cli, randomUUID(), { type: 'user' });
  const result = report('--parent', parent, '--entry-budget', '8');
  expect(result).toContain('| Parent entry limits reached | 1 |');
  expect(result).toContain('Scan incomplete');
  const entries = accesses().filter(access => access.method === 'directory entry');
  expect(entries).toHaveLength(8);
  expect(entries.some(access => access.path === join(cli, 'projects', 'project'))).toBe(true);
  expect(accesses().some(access => access.method.startsWith('readdir'))).toBe(false);
});

it('finds Claude and desktop sources through the parent depth limit', () => {
  const parent = join(root, 'parent');
  const current = randomUUID();
  transcript(join(parent, 'one', 'two', 'three'), current, { type: 'user' });
  const org = join(parent, 'desktop', 'source', 'claude-code-sessions', randomUUID(), 'org');
  write(join(org, 'local_a.json'), JSON.stringify({ cliSessionId: current }));
  transcript(join(parent, 'a', 'b', 'c', 'd'), randomUUID(), { type: 'user' });
  const result = report('--parent', parent);
  expect(result).toContain('| Transcripts | 1 |');
  expect(result).toContain('| All desktop sessions | 1 | 1 | 0 | 0 |');
});

it('refuses invalid explicit sources before opening the output', () => {
  const cli = join(root, 'cli');
  const file = transcript(cli, randomUUID());
  const fileLink = join(root, 'file-link');
  const dangling = join(root, 'dangling');
  fs.symlinkSync(file, fileLink);
  fs.symlinkSync(join(root, 'absent'), dangling);
  write(out, 'previous');
  for (const option of ['--claude-folder', '--desktop', '--parent']) {
    for (const place of [join(root, 'absent'), file, fileLink, dangling]) {
      const child = run('--claude-folder', cli, option, place);
      expect(child.status).toBe(1);
      expect(child.stderr).toMatch(/^Usage: node scripts\/import-shapes\.mjs /);
      expect(fs.readFileSync(out, 'utf8')).toBe('previous');
    }
  }
  expect(accesses().some(access => access.path === out)).toBe(false);
});

function compareRootSpellings(spell: (dir: string) => string) {
  const cli = join(root, 'cli');
  const parent = join(root, 'parent');
  const desk = join(root, 'desktop');
  const current = randomUUID();
  transcript(cli, current, { type: 'user' });
  transcript(join(parent, 'backup'), randomUUID(), { type: 'summary' });
  write(join(desk, 'claude-code-sessions', 'account', 'org', 'local_a.json'), JSON.stringify({ cliSessionId: current }));
  raceAt = 'fixed clocks';
  const plain = report('--claude-folder', cli, '--parent', parent, '--desktop', desk);
  expect(plain).toContain('| Transcripts | 2 |');
  expect(plain).toContain('| All desktop sessions | 1 |');
  expect(report('--claude-folder', spell(cli), '--parent', spell(parent), '--desktop', spell(desk))).toBe(plain);
}

it('reads each explicit root through a linked ancestor', () => {
  fs.symlinkSync(root, join(root, 'home'));
  compareRootSpellings(dir => join(root, 'home', basename(dir)));
});

it.each([1, 2])('reads each explicit root through a chain of %i directory links', length => {
  compareRootSpellings(dir => {
    let target = dir;
    for (let i = 0; i < length; i++) {
      const link = target + '-link';
      fs.symlinkSync(target, link);
      target = link;
    }
    return target;
  });
});

it('resolves a linked ancestor before the following parent component', () => {
  const nested = join(root, 'nested', 'leaf');
  fs.mkdirSync(nested, { recursive: true });
  const alias = join(root, 'short', 'alias');
  fs.mkdirSync(dirname(alias));
  fs.symlinkSync(nested, alias);
  compareRootSpellings(dir => {
    fs.symlinkSync(dir, join(dirname(nested), basename(dir)));
    return alias + '/../' + basename(dir);
  });
});

it('reads relative roots', () => compareRootSpellings(dir => './' + basename(dir)));
it('reads roots with a trailing slash', () => compareRootSpellings(dir => dir + '/'));
for (const volume of ['/System/Volumes/Data', '/Volumes/Macintosh HD']) {
  it.skipIf(!fs.existsSync(volume))(`reads roots through ${volume} (requires the mounted volume)`, () => {
    compareRootSpellings(dir => join(volume, dir));
  });
}

it.each(['validated root replaced', 'root replaced during write'])('preserves the report when a supplied link changes (%s)', at => {
  const cli = join(root, 'cli');
  transcript(cli, randomUUID(), { type: 'summary' });
  const link = join(root, 'linked-root');
  fs.symlinkSync(cli, link);
  race = link;
  raceAt = at;
  const previous = Buffer.from([255, 0, 37]);
  write(out, previous);
  const child = run('--claude-folder', link);
  expect(fs.existsSync(link + '.gone'), 'supplied link replaced after validation').toBe(true);
  expect(child.status, 'exit status after root replacement').toBe(1);
  expect(child.stderr).toBe('Could not safely read the inputs or write the measurement file.\n');
  expect(fs.readFileSync(out)).toEqual(previous);
});

it('preserves an existing report for valid sources with no sessions', () => {
  const cli = join(root, 'empty');
  fs.mkdirSync(cli);
  write(out, 'previous');
  run('--claude-folder', cli);
  expect(fs.readFileSync(out, 'utf8')).toBe('previous');
});

it.each(['--parent', '--claude-folder', '--desktop'].flatMap(option =>
  ['validated root removed', 'validated root replaced', 'validated root linked', 'root descriptor inode',
    'root descriptor device', 'loop during listing', 'root replaced during write']
    .map(at => [option, at])))('refuses to publish when an explicit %s root fails (%s)', (option, at) => {
  const sibling = join(root, 'readable');
  transcript(sibling, randomUUID(), { type: 'user' });
  race = join(root, 'explicit');
  fs.mkdirSync(race);
  raceAt = at;
  const previous = Buffer.from([255, 0, 37]);
  write(out, previous);
  const child = run('--claude-folder', sibling, option, race);
  expect(child.status, child.stderr).toBe(1);
  expect(child.stderr).toBe('Could not safely read the inputs or write the measurement file.\n');
  expect(child.stdout).toBe('');
  expect(fs.readFileSync(out)).toEqual(previous);
});

it.each(['vanish', 'unreadable'])('finishes an incomplete scan after a discovered transcript becomes unavailable (%s)', at => {
  const cli = join(root, 'cli');
  race = transcript(cli, randomUUID(), { type: 'summary' });
  raceAt = at;
  transcript(cli, randomUUID(), { type: 'user' });
  const result = report('--claude-folder', cli);
  expect(result).toContain('| Vanished or unreadable files | 1 |');
  expect(result).toContain('Scan incomplete');
  expect(result).toContain('| `user` | 1 |');
});

it('counts invalid UTF-8 inside JSON strings in both input formats', () => {
  const cli = join(root, 'cli');
  const desktop = join(root, 'desktop');
  const bad = Buffer.concat([Buffer.from('{"type":"user","text":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  write(transcript(cli, randomUUID()), bad);
  write(join(desktop, 'claude-code-sessions', randomUUID(), 'org', 'local_a.json'), bad);
  const result = report('--claude-folder', cli, '--desktop', desktop);
  expect(result).toContain('| Invalid lines | 1 |');
  expect(result).toContain('| Invalid desktop files | 1 |');
  expect(result).not.toContain('| `user` | 1 |');
});

it('refuses a trailing output separator', () => {
  const folder = join(root, 'cli');
  transcript(folder, randomUUID());
  expect(run('--claude-folder', folder, '--out', out + '/').status).toBe(1);
  expect(fs.existsSync(out)).toBe(false);
});

it('reports account sizes from lstat in power-of-two buckets and counts unsized files', () => {
  const cli = join(root, 'cli');
  const other = join(root, 'other');
  const desktop = join(root, 'desk');
  const org = join(desktop, 'claude-code-sessions', randomUUID(), 'org');
  fs.mkdirSync(org, { recursive: true });
  for (const folder of [cli, other]) transcript(folder, randomUUID());
  const files = [join(cli, '.claude.json'), join(cli, '.credentials.json'), join(desktop, 'config.json')] as const;
  write(files[0], Buffer.alloc(17));
  write(files[1], Buffer.alloc(29));
  write(files[2], Buffer.alloc(41));
  fs.symlinkSync(files[0], join(other, '.claude.json'));
  fs.mkdirSync(join(other, '.credentials.json'));
  const result = report('--claude-folder', cli, other, '--desktop', desktop);
  for (const row of ['.claude.json | 16 B to 32 B', '.credentials.json | 16 B to 32 B', 'config.json | 32 B to 64 B',
    '.claude.json | n/a', '.credentials.json | n/a']) expect(result).toContain('| ' + row + ' | 1 |');
  expect(result).not.toMatch(/\| (17|29|41) \|/);
  expectPrivate([...files]);
  foreign = '.credentials.json';
  const unavailable = report('--claude-folder', cli);
  expect(unavailable).toContain('| .credentials.json | n/a | 1 |');
});

it.each(['plain', 'dotfiles', '.claude'])('sizes the account beside the supplied default folder (%s)', layout => {
  const home = join(root, 'home');
  const folder = join(home, '.claude');
  const account = join(home, '.claude.json');
  write(account, Buffer.alloc(29));
  transcript(folder, randomUUID(), { type: 'user' });
  const protectedFiles = [account];
  if (layout !== 'plain') {
    const target = join(root, 'managed', layout);
    fs.mkdirSync(dirname(target));
    fs.renameSync(folder, target);
    fs.symlinkSync(target, folder);
    const unrelated = join(dirname(target), '.claude.json');
    write(unrelated, Buffer.alloc(128));
    protectedFiles.push(unrelated);
  }
  fs.symlinkSync(home, join(root, 'linked-home'));
  fs.mkdirSync(join(home, 'nested'));
  const result = report('--claude-folder', './linked-home/nested/../.claude/');
  expect(result).toContain('| Transcripts | 1 |');
  expect(result.match(/^\| \.claude\.json \|.*$/gm)).toEqual(['| .claude.json | 16 B to 32 B | 1 |']);
  expectPrivate(protectedFiles);
});

it.each(['symbolic', 'hard'])('reports n/a for a %s link beside the supplied default folder', kind => {
  const target = join(root, 'managed');
  transcript(target, randomUUID());
  fs.symlinkSync(target, join(root, '.claude'));
  const account = join(root, '.claude.json');
  const original = join(root, 'original');
  write(original, Buffer.alloc(29));
  if (kind === 'symbolic') fs.symlinkSync(original, account);
  else fs.linkSync(original, account);
  expect(report('--claude-folder', '.claude')).toContain('| .claude.json | n/a | 1 |');
  expectPrivate([account, original]);
});

it('uses the lexical parent for the account and follows the root spelling for transcripts', () => {
  const home = join(root, 'home');
  const managed = join(root, 'managed');
  const leaf = join(managed, 'leaf');
  fs.mkdirSync(leaf, { recursive: true });
  write(join(home, '.claude.json'), Buffer.alloc(29));
  write(join(managed, '.claude.json'), Buffer.alloc(128));
  transcript(join(managed, '.claude'), randomUUID());
  fs.symlinkSync(leaf, join(home, 'alias'));
  const result = report('--claude-folder', './home/alias/../.claude/');
  expect(result).toContain('| Transcripts | 1 |');
  expect(result.match(/^\| \.claude\.json \|.*$/gm)).toEqual(['| .claude.json | 16 B to 32 B | 1 |']);
});

it('counts the supplied home account once when several roots reach the same transcripts', () => {
  const target = join(root, 'managed', '.claude');
  transcript(target, randomUUID());
  write(join(root, 'managed', '.claude.json'), Buffer.alloc(128));
  write(join(root, '.claude.json'), Buffer.alloc(29));
  fs.symlinkSync(target, join(root, 'custom'));
  fs.symlinkSync(target, join(root, '.claude'));
  fs.symlinkSync(root, join(root, 'home'));
  const result = report('--claude-folder', 'custom', '.claude', 'home/.claude');
  expect(result).toContain('| Transcripts | 1 |');
  expect(result.match(/^\| \.claude\.json \|.*$/gm)).toEqual(['| .claude.json | 16 B to 32 B | 1 |']);
});

it('keeps a measured window hit when the file vanishes before the census', () => {
  const cli = join(root, 'cli');
  race = transcript(cli, randomUUID(), { type: 'summary' });
  raceAt = 'vanish at census';
  const result = report('--claude-folder', cli);
  expect(result).toContain('| 512 KiB | 1 | 1 | 100.0% |');
  expect(result).toContain('| Vanished or unreadable files | 1 |');
  expect(result).not.toContain('| `summary` | 1 |');
});

it('combines creation evidence from copies of the same session', () => {
  const cli = join(root, 'cli');
  const copy = join(root, 'copy');
  const id = randomUUID();
  transcript(cli, id, { type: 'pr-link' });
  transcript(copy, id, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'create_pull_request' }] } });
  const result = report('--claude-folder', cli, copy);
  expect(result).toContain('| pr-link plus creation | 1 |');
  expect(result).toContain('| Create pull request tool | 1 |');
});

it('scans an explicit source in full after a parent reaches its entry budget', () => {
  const parent = join(root, 'parent');
  const cli = join(parent, 'cli');
  for (let i = 0; i < 10; i++) transcript(cli, randomUUID(), { type: 'user' });
  const result = report('--parent', parent, '--claude-folder', cli, '--entry-budget', '5');
  expect(result).toContain('| Transcripts | 10 |');
  expect(result).toContain('| `user` | 10 |');
  expect(result).toContain('| Parent entry limits reached | 1 |');
});

it('counts independent empty desktop sessions during a partial scan', () => {
  const cli = join(root, 'cli');
  const desktop = join(root, 'desktop');
  const empty = randomUUID();
  const unavailable = randomUUID();
  transcript(cli, empty);
  race = transcript(cli, unavailable, { type: 'user' });
  raceAt = 'unreadable';
  const org = join(desktop, 'claude-code-sessions', randomUUID(), 'org');
  write(join(org, 'local_available.json'), JSON.stringify({ cliSessionId: empty }));
  write(join(org, 'local_unreadable.json'), JSON.stringify({ cliSessionId: unavailable, priorCliSessionIds: [empty] }));
  const result = report('--claude-folder', cli, '--desktop', desktop);
  expect(result).toContain('| Empty | 1 | 0 | 1 | 0 |');
});

it('preserves every previous byte on a partial report write and cleans up its own temporary file', () => {
  const cli = join(root, 'cli');
  transcript(cli, randomUUID(), { type: 'user' });
  const original = Buffer.from([0xff, 0, 0x41]);
  write(out, original);
  const unrelated = join(measurements, '.import-shapes-' + randomUUID() + '.tmp');
  write(unrelated, 'keep');
  raceAt = 'full output';
  const failure = run('--claude-folder', cli);
  expect(failure.status).toBe(1);
  expect(fs.readFileSync(out)).toEqual(original);
  const writes = accesses().filter(access => access.method === 'openSync' && access.path && dirname(access.path) === measurements);
  expect(writes).toHaveLength(1);
  expect(basename(writes[0]?.path ?? '')).toMatch(/^\.import-shapes-.+\.tmp$/);
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  expect(Number(writes[0]?.flags) & flags).toBe(flags);
  expect(fs.readFileSync(unrelated, 'utf8')).toBe('keep');
  expect(fs.readdirSync(measurements).sort()).toEqual([basename(out), basename(unrelated)].sort());
  raceAt = undefined;
  const before = identity(out);
  expect(report('--claude-folder', cli)).toContain('| `user` | 1 |');
  expect(identity(out)).not.toBe(before);
  expect(fs.statSync(out).mode & 0o777).toBe(0o600);
});

it('keeps private keys and type values out of the report with or without the flag', () => {
  const cli = join(root, 'cli');
  const names = ['coral-meadow', 'maple-harbor', 'silver-orchard', 'maple-lane'];
  const content = names.map(type => ({ type }));
  const record = { type: 'assistant', ...Object.fromEntries(names.map(name => [name, true])), message: { content } };
  for (let file = 0; file < 2; file++) {
    const records = [record, ...names.map(type => ({ type }))];
    transcript(cli, randomUUID(), ...records, ...records, ...records);
  }
  for (const flag of [[], ['--show-unfamiliar']]) {
    const child = run('--claude-folder', cli, ...flag);
    expect(child.status, child.stderr).toBe(0);
    expect(child.stderr).toBe('');
    if (!flag.length) expect(child.stdout).toBe('');
    const body = fs.readFileSync(out, 'utf8');
    for (const name of names) {
      expect(body).not.toContain(name);
      if (flag.length) expect(child.stdout.split(/\s+/)).toContain(name);
    }
    expect(body).toContain('| `<other type>` | 24 |');
    expect(body).toContain('| `assistant` | `<other key>` | 24 |');
  }
});

it.each(['temporary fstat', 'temporary inode', 'temporary device'])('leaves an unverified temporary entry in place (%s)', at => {
  const cli = join(root, 'cli');
  transcript(cli, randomUUID());
  write(out, 'previous');
  raceAt = at;
  const child = run('--claude-folder', cli);
  expect(child.status).toBe(1);
  expect(accesses().filter(access => access.method === 'unlink')).toEqual([]);
  expect(child.stderr).toBe('A temporary file may remain in the output folder.\n');
  expect(fs.readFileSync(out, 'utf8')).toBe('previous');
  expect(fs.readdirSync(measurements).filter(name => name.startsWith('.import-shapes-'))).toHaveLength(1);
});

it.each([0o277, 0o777])('publishes an owner-readable and owner-writable report under umask %i', mask => {
  const cli = join(root, 'cli');
  transcript(cli, randomUUID());
  outputMask = mask;
  const child = run('--claude-folder', cli);
  expect(child.status, child.stderr).toBe(0);
  expect(fs.statSync(out).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(out, 'utf8')).toContain('# Import shapes');
});

it.each([
  ['projects', 'denied directory', '--parent'], ['claude-code-sessions', 'disappear after lookup', '--parent'],
  ['projects', 'denied directory', '--claude-folder'], ['claude-code-sessions', 'disappear after lookup', '--desktop'],
])('counts an unavailable %s directory (%s, %s) and scans its sibling', (base, at, option) => {
  const parent = join(root, 'parent');
  const profile = join(parent, 'profile');
  const sibling = join(parent, 'sibling');
  transcript(sibling, randomUUID(), { type: 'summary' });
  race = join(profile, base);
  fs.mkdirSync(race, { recursive: true });
  raceAt = at;
  if (at === 'denied directory') fs.chmodSync(race, 0);
  try {
    const args = option === '--parent' ? [option, parent] : [option, profile, '--claude-folder', sibling];
    const body = report(...args);
    expect(body).toContain('| Vanished directories | 1 |');
    expect(body).toContain('Scan incomplete');
    expect(body).toContain('| `summary` | 1 |');
  } finally {
    if (at === 'denied directory') fs.chmodSync(race, 0o700);
  }
});

it('marks a missing prior transcript unknown when its source has a directory failure', () => {
  const parents = [join(root, 'complete'), join(root, 'mixed')];
  for (const parent of parents) {
    const profile = join(parent, 'profile');
    const current = randomUUID();
    const prior = randomUUID();
    transcript(profile, current);
    if (parent === parents[1]) {
      race = join(profile, 'projects', 'offline');
      write(join(race, prior + '.jsonl'), JSON.stringify({ type: 'user' }));
    }
    write(join(profile, 'claude-code-sessions', randomUUID(), 'org', 'local_current.json'),
      JSON.stringify({ cliSessionId: current, priorCliSessionIds: [prior] }));
  }
  const healthy = report('--parent', ...parents);
  expect(healthy).toContain('| Empty | 1 | 0 | 1 | 0 |');
  expect(healthy).toContain('| Unknown | 0 | 0 | 0 | 0 |');
  raceAt = 'denied directory';
  const incomplete = report('--parent', ...parents);
  expect(incomplete).toContain('| Vanished directories | 1 |');
  expect(incomplete).toContain('| Empty | 1 | 0 | 1 | 0 |');
  expect(incomplete).toContain('| Unknown | 1 | 0 | 1 | 0 |');
});

it.each(['projects', 'claude-code-sessions'].flatMap(base =>
  ['explicit folder', 'parent'].flatMap(kind =>
    ['listed child disappears', 'listed child becomes file', 'listed child becomes link'].map(at => [base, kind, at]))))(
  'counts a listed %s directory that changes under its %s (%s)', (base, kind, at) => {
    const folder = join(root, 'source');
    race = join(folder, base);
    fs.mkdirSync(race, { recursive: true });
    raceAt = at;
    const sibling = join(root, 'sibling');
    transcript(sibling, randomUUID(), { type: 'summary' });
    const option = kind === 'parent' ? '--parent' : base === 'projects' ? '--claude-folder' : '--desktop';
    const body = report(option, folder, '--claude-folder', sibling);
    expect(fs.existsSync(race + '.gone'), 'listed directory moved before inspection').toBe(true);
    expect(body).toContain('| Vanished directories | 1 |');
    expect(body).toContain('Scan incomplete');
    expect(body).toContain('| `summary` | 1 |');
  });

it('associates a failed account with both overlapping parents in either order', () => {
  const outer = join(root, 'parent');
  const inner = join(outer, 'group');
  const account = join(inner, 'unavailable');
  const backup = join(root, 'backup');
  const current = randomUUID();
  const prior = randomUUID();
  transcript(backup, current);
  transcript(account, prior, { type: 'user' });
  transcript(join(outer, 'other'), randomUUID(), { type: 'summary' });
  for (const parent of [outer, inner]) {
    const org = join(parent, 'desktop', 'claude-code-sessions', 'account', 'org');
    write(join(org, 'local_current.json'), JSON.stringify({ cliSessionId: current, priorCliSessionIds: [prior] }));
  }
  fs.chmodSync(account, 0);
  try {
    if (process.getuid?.() === 0) {
      race = account;
      raceAt = 'denied account entry';
    }
    for (const parents of [[outer, inner], [inner, outer]]) {
      const body = report('--parent', ...parents, '--claude-folder', backup);
      expect(body).toContain('| Vanished directories | 1 |');
      expect(body).toContain('| Unknown | 2 | 0 | 2 | 0 |');
      expect(body).toContain('| Empty | 0 | 0 | 0 | 0 |');
    }
  } finally {
    fs.chmodSync(account, 0o700);
  }
});

it('keeps a desktop-only directory failure out of transcript uncertainty', () => {
  const parent = join(root, 'parent');
  const current = randomUUID();
  transcript(join(parent, 'cli'), current);
  const org = join(parent, 'desktop', 'claude-code-sessions', 'account', 'org');
  write(join(org, 'local_current.json'), JSON.stringify({ cliSessionId: current, priorCliSessionIds: [randomUUID()] }));
  race = join(parent, 'other-desktop', 'claude-code-sessions');
  fs.mkdirSync(race, { recursive: true });
  raceAt = 'denied directory';
  const body = report('--parent', parent);
  expect(body).toContain('| Vanished directories | 1 |');
  expect(body).toContain('| Empty | 1 | 0 | 1 | 0 |');
  expect(body).toContain('| Unknown | 0 | 0 | 0 | 0 |');
});

it.each([1, 2])('continues past an unreadable account folder at depth %i', depth => {
  const parent = join(root, 'parent');
  const account = join(depth === 1 ? parent : join(parent, 'group'), 'account');
  transcript(account, randomUUID(), { type: 'user' });
  transcript(join(parent, 'sibling'), randomUUID(), { type: 'summary' });
  fs.chmodSync(account, 0);
  try {
    if (process.getuid?.() === 0) {
      race = account;
      raceAt = 'denied account entry';
    }
    const body = report('--parent', parent);
    expect(body).toContain('| Vanished directories | 1 |');
    expect(body).toContain('Scan incomplete');
    expect(body).toContain('| `summary` | 1 |');
    expect(body).not.toContain('| `user` |');
  } finally {
    fs.chmodSync(account, 0o700);
  }
});

it.each(['projects', 'claude-code-sessions'])('continues past ELOOP while listing %s', base => {
  const parent = join(root, 'parent');
  race = join(parent, 'account', base);
  fs.mkdirSync(race, { recursive: true });
  raceAt = 'loop during listing';
  transcript(join(parent, 'sibling'), randomUUID(), { type: 'summary' });
  const body = report('--parent', parent);
  expect(body).toContain('| Vanished directories | 1 |');
  expect(body).toContain('Scan incomplete');
  expect(body).toContain('| `summary` | 1 |');
});

it('counts an account that loses access after lookup only once across its sources', () => {
  const parent = join(root, 'parent');
  race = join(parent, 'account');
  transcript(race, randomUUID(), { type: 'user' });
  fs.mkdirSync(join(race, 'claude-code-sessions'));
  raceAt = 'account denied after lookup';
  transcript(join(parent, 'sibling'), randomUUID(), { type: 'summary' });
  const body = report('--parent', parent);
  expect(body).toContain('| Vanished directories | 1 |');
  expect(body).toContain('Scan incomplete');
  expect(body).toContain('| `summary` | 1 |');
  expect(body).not.toContain('| `user` |');
});

it.each(['prior project', 'whole projects directory'])('tracks the parent of the failed %s with separate desktop metadata', failure => {
  const parent = join(root, 'mixed');
  const other = join(root, 'healthy');
  const unrelated = join(root, 'unrelated');
  const cli = join(parent, 'account');
  const current = randomUUID();
  const prior = randomUUID();
  const titled = randomUUID();
  const projects = join(cli, 'projects');
  write(join(projects, 'prior', prior + '.jsonl'), '{"type":"user"}');
  transcript(join(root, 'backup'), current);
  transcript(join(other, 'cli'), titled, { type: 'summary' });
  const unrelatedProject = dirname(transcript(join(unrelated, 'cli'), randomUUID(), { type: 'user' }));
  for (const [location, id] of [[parent, current], [other, titled]] as const) {
    const org = join(location, 'desktop', 'claude-code-sessions', randomUUID(), 'org');
    write(join(org, 'local_current.json'), JSON.stringify({ cliSessionId: id,
      priorCliSessionIds: [location === parent ? prior : randomUUID()] }));
  }
  const args = ['--parent', parent, other, unrelated, '--claude-folder', join(root, 'backup')];
  const healthy = report(...args);
  expect(healthy).toContain('| Empty | 1 | 1 | 0 | 0 |');
  expect(healthy).toContain('| Unknown | 0 | 0 | 0 | 0 |');
  race = unrelatedProject;
  raceAt = 'denied directory';
  const independent = report(...args);
  expect(independent).toContain('| Vanished directories | 1 |');
  expect(independent).toContain('| Empty | 1 | 1 | 0 | 0 |');
  expect(independent).toContain('| Unknown | 0 | 0 | 0 | 0 |');
  race = failure === 'prior project' ? join(projects, 'prior') : projects;
  const body = report(...args);
  expect(body).toContain('| Vanished directories | 1 |');
  expect(body).toContain('| Unknown | 1 | 0 | 1 | 0 |');
  expect(body).toContain('| Empty | 1 | 1 | 0 | 0 |');
});

it('counts a session as unknown when permissions hide its prior transcript', context => {
  const parent = join(root, 'parent');
  const cli = join(parent, 'cli');
  const projects = join(cli, 'projects');
  const backup = join(root, 'backup');
  const current = randomUUID();
  const prior = randomUUID();
  transcript(cli, prior, { type: 'user' });
  transcript(backup, current);
  const org = join(parent, 'desktop', 'claude-code-sessions', randomUUID(), 'org');
  write(join(org, 'local_current.json'), JSON.stringify({ cliSessionId: current, priorCliSessionIds: [prior] }));

  const mode = fs.statSync(projects).mode & 0o7777;
  fs.chmodSync(projects, 0o000);
  try {
    try {
      fs.readdirSync(projects);
    } catch (error) {
      expect(error).toHaveProperty('code', 'EACCES');
      const body = report('--parent', parent, '--claude-folder', backup);
      expect(body).toContain('| Vanished directories | 1 |');
      expect(body).toContain('| Unknown | 1 | 0 | 1 | 0 |');
      expect(body).toContain('| Empty | 0 | 0 | 0 | 0 |');
      return;
    }
    context.skip('This process can list a mode-000 directory.');
  } finally {
    fs.chmodSync(projects, mode);
  }
});

it('skips a different projects directory installed after the source lookup', () => {
  const parent = join(root, 'parent');
  race = join(parent, 'profile', 'projects');
  fs.mkdirSync(race, { recursive: true });
  write(join(race + '.replacement', 'project', randomUUID() + '.jsonl'), '{"type":"user"}');
  transcript(join(parent, 'sibling'), randomUUID(), { type: 'summary' });
  raceAt = 'replace after lookup';
  const body = report('--parent', parent);
  expect(body).toContain('| Vanished directories | 1 |');
  expect(body).toContain('| `summary` | 1 |');
  expect(body).not.toContain('| `user` |');
});

it.each(['current transcript', 'desktop metadata'])('associates a missing prior with the failed source of its %s', match => {
  const cli = join(root, 'cli');
  const other = join(root, 'other');
  const desktop = match === 'desktop metadata' ? cli : other;
  const current = randomUUID();
  const prior = randomUUID();
  transcript(match === 'current transcript' ? cli : other, current);
  race = join(cli, 'projects', 'offline');
  write(join(race, prior + '.jsonl'), '{"type":"user"}');
  raceAt = 'denied directory';
  const org = join(desktop, 'claude-code-sessions', randomUUID(), 'org');
  write(join(org, 'local_current.json'), JSON.stringify({ cliSessionId: current, priorCliSessionIds: [prior] }));
  write(join(org, 'local_empty.json'), JSON.stringify({ cliSessionId: current }));
  const body = report('--claude-folder', cli, other, '--desktop', desktop);
  expect(body).toContain('| Empty | 1 | 0 | 1 | 0 |');
  expect(body).toContain('| Unknown | 1 | 0 | 1 | 0 |');
});

it.each(['vanish directory', 'denied directory', 'replaced directory'])('counts a listed project directory that becomes unavailable (%s)', at => {
  const cli = join(root, 'cli');
  const sibling = transcript(cli, randomUUID(), { type: 'summary' });
  race = join(dirname(dirname(sibling)), 'unavailable');
  write(join(race, randomUUID() + '.jsonl'), '{"type":"user"}');
  raceAt = at;
  if (at === 'denied directory') fs.chmodSync(race, 0);
  try {
    const result = report('--claude-folder', cli);
    expect(result).toContain('Scan incomplete');
    expect(result).toContain('| Vanished directories | 1 |');
    expect(result).toContain('| `summary` | 1 |');
    expect(result).not.toContain('| `user` |');
  } finally {
    if (at === 'denied directory') fs.chmodSync(race, 0o700);
  }
});

it.each([
  'if gh pr create; then :; fi', 'while gh pr create; do :; done', 'until gh pr create; do :; done',
  'true && gh pr create', 'false || gh pr create', 'true; gh pr create',
  'echo | gh pr create', '(gh pr create)', '{ gh pr create; }', '! gh pr create',
  "cat <<'END'\nignored\nEND\ngh pr create",
  'cat <<-END <<NEXT\n\tignored\n\tEND\nmore\nNEXT\ngh pr create',
])('counts a creation call in command position in %j', command => {
  const cli = join(root, 'cli');
  transcript(cli, randomUUID(), { type: 'pr-link' }, {
    type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] },
  });
  const result = report('--claude-folder', cli);
  expect(result).toContain('| gh pr create | 1 |');
  expect(result).toContain('| pr-link plus creation | 1 |');
});

it('ignores a creation command in here-document bodies, literal arguments and comments', () => {
  const cli = join(root, 'cli');
  const commands = ["cat <<-'END' # comment\n\tgh pr create\n\tEND\n:",
    "cat <<A <<'B'\nA\nif gh pr create; then :; fi\nB", 'cat <<END\ngh pr create',
    'echo if gh pr create', 'echo ! gh pr create', 'echo "{ gh pr create; }"',
    "echo '<<END' # if gh pr create"];
  transcript(cli, randomUUID(), { type: 'pr-link' }, {
    type: 'assistant', message: { content: commands.map(command => ({ type: 'tool_use', name: 'Bash', input: { command } })) },
  });
  expect(report('--claude-folder', cli)).toContain('| gh pr create | 0 |');
});

it('limits uncertainty about empty desktop sessions to their own parent', () => {
  const cli = join(root, 'transcripts');
  const complete = join(root, 'complete');
  const limited = join(root, 'limited');
  for (const parent of [complete, limited]) {
    const org = join(parent, 'desktop', 'claude-code-sessions', randomUUID(), 'org');
    const files = parent === limited ? 10 : 1;
    for (let i = 0; i < files; i++) {
      const id = randomUUID();
      transcript(cli, id);
      write(join(org, 'local_' + i + '.json'), JSON.stringify({ cliSessionId: id }));
    }
  }
  const result = report('--parent', limited, complete, '--claude-folder', cli, '--entry-budget', '5');
  expect(result).toContain('| Parent entry limits reached | 1 |');
  expect(result).toContain('| Empty | 1 | 0 | 1 | 0 |');
  expect(result).toContain('| Unknown | 2 | 0 | 2 | 0 |');
});

it('uses the largest successfully scanned copy when the largest discovered copy vanishes', () => {
  const copies = [join(root, 'large'), join(root, 'small'), join(root, 'medium')] as const;
  const id = randomUUID();
  race = transcript(copies[0], id, { type: 'ai-title', aiTitle: 'x'.repeat(100) });
  raceAt = 'vanish at census';
  transcript(copies[1], id, { type: 'user' });
  const medium = transcript(copies[2], id, { type: 'custom-title', customTitle: 'sample' });
  write(out, 'previous');
  const result = run('--claude-folder', ...copies);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  const body = fs.readFileSync(out, 'utf8');
  expect(body).toContain('Scan incomplete');
  expect(body).toContain('| custom-title | 1 |');
  expect(body).toContain('| Unique sessions | 1 |');
  const desktop = join(root, 'desktop');
  write(join(desktop, 'claude-code-sessions', randomUUID(), 'org', 'local_a.json'), JSON.stringify({ cliSessionId: id }));
  fs.renameSync(race + '.gone', race);
  expect(report('--claude-folder', ...copies, '--desktop', desktop)).toContain('| current | present | ' + fs.statSync(medium).size + ' |');
});

it('names usage fields only inside the message usage and cache creation objects', () => {
  const cli = join(root, 'cli');
  const cache = { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 2 };
  const usage = { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4,
    service_tier: 'standard', cache_creation: cache };
  transcript(cli, randomUUID(), { type: 'assistant', usage, message: { usage, ...cache, content: [{ type: 'text', ...usage }] } });
  const result = report('--claude-folder', cli);
  for (const key of [...Object.keys(usage), ...Object.keys(cache)]) expect(result).toContain('| `assistant` | `' + key + '` | 1 |');
});

it.each([
  ['openSync', 'const fd = fs.openSync(path, "r"); fs.readSync(fd, Buffer.alloc(1)); fs.closeSync(fd)'],
  ['readFileSync', 'fs.readFileSync(path)'],
  ['readSync', 'const fd = fs.openSync(path, "r"); fs.readSync(fd, Buffer.alloc(1)); fs.closeSync(fd)'],
  ['open', 'const fd = await call(fs.open, path, "r"); fs.readSync(fd, Buffer.alloc(1)); fs.closeSync(fd)'],
  ['readFile', 'await call(fs.readFile, path)'],
  ['read', 'const fd = fs.openSync(path, "r"); await call(fs.read, fd, Buffer.alloc(1), 0, 1, 0); fs.closeSync(fd)'],
  ['createReadStream', 'for await (const chunk of fs.createReadStream(path)) {}'],
  ['open', 'const handle = await fs.promises.open(path); await handle.readFile(); await handle.close()'],
  ['readFile', 'await fs.promises.readFile(path)'],
  ['opendirSync', 'fs.opendirSync(path).closeSync()'],
  ['opendir', 'await (await call(fs.opendir, path)).close()'],
  ['opendir', 'await (await fs.promises.opendir(path)).close()'],
  ['readdirSync', 'fs.readdirSync(path)'],
  ['readdir', 'await call(fs.readdir, path)'],
  ['readdir', 'await fs.promises.readdir(path)'],
])('detects direct protected access with %s via %s', (method, operation) => {
  const path = join(root, 'config.json');
  if (method.includes('dir')) fs.mkdirSync(path);
  else write(path, 'fixture');
  const program = `import fs from 'node:fs'; import { promisify } from 'node:util';
    const call = (fn, ...args) => promisify(fn)(...args);
    const path = process.argv[1]; ${operation}`;
  const child = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e', program, path], {
    cwd: root, encoding: 'utf8', env: { HOME: root, SHAPE_OPEN_LOG: log },
  });
  expect(child.status, child.stderr).toBe(0);
  const route = (operation.includes('fs.promises.') ? 'fs.promises.' : 'fs.') + method;
  expect(accesses().filter(access => access.route === route && access.id === identity(path)),
    `${route} records the protected identity for config.json`).not.toHaveLength(0);
  if (method === 'open' || method === 'openSync') {
    expect(accesses(), `${route} records the opened protected identity for config.json`)
      .toContainEqual({ method: 'opened', route, path, id: identity(path) });
  }
  expect(() => expectPrivate([path]), `${route} detects the protected basename config.json`).toThrow(/matched protected basename for config.json/);
});

it('carries a partial transcript parent to its desktop session and keeps positive user evidence', () => {
  const parent = join(root, 'limited');
  const cli = join(parent, 'cli');
  const desktop = join(root, 'desktop');
  const org = join(desktop, 'claude-code-sessions', randomUUID(), 'org');
  const current = randomUUID();
  transcript(cli, current);
  // All project entries belong to this session, whichever directory entry is read first.
  for (let i = 0; i < 8; i++) write(join(cli, 'projects', 'copy' + i, current + '.jsonl'), '');
  const prior = randomUUID();
  const complete = join(root, 'complete');
  transcript(complete, prior, { type: 'user' });
  write(join(org, 'local_a.json'), JSON.stringify({ cliSessionId: current }));
  write(join(org, 'local_b.json'), JSON.stringify({ cliSessionId: current, priorCliSessionIds: [prior] }));
  const result = report('--desktop', desktop, '--parent', parent, '--claude-folder', complete, '--entry-budget', '5');
  expect(result).toContain('| All desktop sessions | 2 | 0 | 2 | 0 |');
  expect(result).toContain('| Empty | 0 | 0 | 0 | 0 |');
  expect(result).toContain('| Unknown | 1 | 0 | 1 | 0 |');
});

it.each(['basename', 'identity'])('names the protected %s and read route in a spy failure', check => {
  const protectedFile = join(root, 'config.json');
  const alias = join(root, 'copy');
  write(protectedFile, 'fixture');
  fs.linkSync(protectedFile, alias);
  const path = check === 'basename' ? protectedFile : alias;
  const child = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e',
    "import fs from 'node:fs'; await fs.promises.readFile(process.argv[1])", path], {
    cwd: root, encoding: 'utf8', env: { HOME: root, SHAPE_OPEN_LOG: log },
  });
  expect(child.status, child.stderr).toBe(0);
  expect(() => expectPrivate([protectedFile])).toThrow(`fs.promises.readFile matched protected ${check} for config.json`);
});

it.each([
  ["unquoted", "cat <<EOF\nignore\nEOF\ngh pr create", 1],
  ["strip-tabs", "cat <<-EOF\n\tignore\n\tEOF\ngh pr create", 1],
  ["single-quote", "cat <<'EOF'\ngh pr create\nEOF\ngh pr create", 1],
  ["double-quote", "cat <<\"EOF\"\ngh pr create\nEOF\ngh pr create", 1],
  ["opening-end-space", "cat <<EOF   \nbody\nEOF\ngh pr create", 1],
  ["delim-space", "cat <<EOF\nEOF   \ngh pr create\nEOF", 0],
  ["quoted-delim-with-space", "cat <<\"EOF \" \ncontent\nEOF \ngh pr create", 1],
  ["delim-in-body-string", "cat <<EOF\n\"EOF\"\ngh pr create\nEOF", 0],
  ["opening-in-string", "echo \"<<EOF\"\ngh pr create", 1],
  ["body-literal", "cat <<EOF\ngh pr create\nEOF", 0],
  ["nested-subst", "echo \"$(printf %s \"$(gh pr create)\")\"", 1],
  ["subst-with-paren", "echo \"$( (echo sample); gh pr create )\"", 1],
  ["here-string-true", "cat <<<sample; gh pr create", 1],
  ["here-string-quoted", "cat <<< \"gh pr create\"", 0],
  ["here-string-subst", "cat <<< \"$(gh pr create)\"", 1],
  ["if", "if gh pr create; then :; fi", 1],
  ["while", "while gh pr create; do :; done", 1],
  ["until", "until gh pr create; do :; done", 1],
  ["and", "true && gh pr create", 1],
  ["or", "false || gh pr create", 1],
  ["semicolon", "true; gh pr create", 1],
  ["pipe", ": | gh pr create", 1],
  ["group", "( gh pr create )", 1],
  ["brace", "{ gh pr create; }", 1],
  ["bang", "! gh pr create", 1],
  ["echo", "echo gh pr create", 0],
  ["quoted", "printf \"%s\" \"if gh pr create; then :; fi\"", 0],
  ["comment", "true # log; gh pr create", 0],
  ["comment-after-separator", ":;# TODO: review; gh pr create", 0],
  ["escaped-newline", "gh pr \\\ncreate --draft", 1],
  ["argument-after-substitution", "echo \"$(printf %s hello)\" gh pr create", 0],
  ["quoted-command-token", "\"gh\" pr create", 1],
  ["line-after-background", "true & gh pr create", 1],
  ["false-command", "cat <<< \"abc\" # log: if gh pr create", 0],
  ["bracket-in-comment", "true;# fixture says (gh pr create)", 0],
  ["shell-quote-in-arg", "echo \"hello (gh pr create)\"", 0],
  ["nested-heredoc", "cat <<OUT \"$(cat <<IN\nalpha\nIN\n)\"\nOUT\ngh pr create", 1],
  ["escaped-hash", "echo foo\\ # log; gh pr create", 1],
  ["backtick substitution", "echo \"`gh pr create`\"", 1],
  ["literal backticks", "echo '`gh pr create`'", 0],
  ["escaped delimiter", "cat <<\\EOF\ngh pr create\nEOF", 0],
  ["continued word", "g\\\nh pr cre\\\nate", 1],
  ["quoted keyword", "'if' gh pr create", 0],
  ["quoted prefix", "'FOO=bar' gh pr create", 0],
  ["prefix with quoted value", "FOO=\"one two\" gh pr create", 1],
  ["quoted exclamation", "'!' gh pr create", 0],
  ["joined substitution argument", "echo \"$(printf text)\"gh pr create", 0],
  ["here-string before command", "<<< \"sample\" gh pr create", 1],
  ["env assignment", "env GH_PROMPT_DISABLED=1 gh pr create --fill", 1],
  ["repo short option", "gh -R demo/sample pr create --draft --fill", 1],
  ["repo long option", "gh --repo demo/sample pr create --fill", 1],
  ["env clear", "env -i FOO=1 gh pr create", 1],
  ["repo and title", "gh -R x/y pr create -t t", 1],
  ["repo attached", "gh --repo=x/y pr create", 1],
  ["env unset", "env -u UNUSED FOO=1 BAR=two gh pr create", 1],
  ["env split words", "env -S 'FOO=1 gh pr create' --fill", 1],
  ["env option after assignment", "env FOO=1 -i gh pr create", 0],
  ["repo operand", "gh --repo pr create", 0],
  ["issue with repo", "gh --repo=x/y issue create", 0],
  ["absolute gh command", "/opt/homebrew/bin/gh pr create --title Fix --body-file notes.md", 1],
  ["absolute gh in env", "env FOO=1 /usr/local/bin/gh pr create", 1],
  ["relative gh command", "./gh pr create", 1],
  ["absolute gh argument", "echo /opt/homebrew/bin/gh pr create", 0],
  ["similar executable name", "./other-gh pr create", 0],
  ["short attached repo before pr", "gh -Rdemo/cli pr create --draft --fill", 1],
  ["short repo after pr", "gh pr -R demo/cli create --base main --fill", 1],
  ["short attached repo after pr", "gh pr -Rdemo/cli create", 1],
  ["long repo after pr", "gh pr --repo demo/cli create", 1],
  ["long attached repo after pr", "gh pr --repo=demo/cli create", 1],
  ["repo options in both positions", "gh -Rdemo/one pr --repo demo/two create", 1],
  ["short equals before pr", "gh -R=demo/cli pr create", 0],
  ["short equals after pr", "gh pr -R=demo/cli create", 0],
  ["create as repo operand", "gh pr -R create view", 0],
  ["different pr command", "gh pr --repo=demo/cli view", 0],
  ["exec command", "exec gh pr create", 1],
  ["exec absolute gh", "exec /usr/local/bin/gh pr create --fill", 1],
  ["exec as argument", "echo exec gh pr create", 0],
  ["absolute env assignment", "/usr/bin/env GH_REPO=demo/repo /usr/local/bin/gh pr create --draft", 1],
  ["relative env unset", "./env -u UNUSED FOO=1 gh pr create", 1],
  ["absolute env as argument", "echo /usr/bin/env FOO=1 gh pr create", 0],
] as const)('reads shell words for %s', (_label, command, expected) => {
  const cli = join(root, 'cli');
  const content = [{ type: 'tool_use', name: 'Bash', input: { command } }];
  transcript(cli, randomUUID(), { type: 'pr-link' }, { type: 'assistant', message: { content } });
  const result = report('--claude-folder', cli);
  expect(result).toContain('| gh pr create | ' + expected + ' |');
  expect(result).toContain('| pr-link plus creation | ' + expected + ' |');
});

it('identifies the shell command counts as estimates in the report header', () => {
  const cli = join(root, 'cli');
  transcript(cli, randomUUID());
  const header = report('--claude-folder', cli).split('## Sources')[0];
  expect(header).toMatch(/shell words/i);
  expect(header).toMatch(/estimates/i);
});

it('states in the report header that it omits input field values and transcript text', () => {
  const cli = join(root, 'cli');
  transcript(cli, randomUUID());
  const header = report('--claude-folder', cli).split('## Sources')[0];
  expect(header).toContain('The report omits input field values and transcript text.');
});
