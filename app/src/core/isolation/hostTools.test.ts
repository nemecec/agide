import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostTools, hostDirectory, hostTools, INSTALL_DIRECTORIES, requireAbsoluteFile, setHostTools, SYSTEM_DIRECTORIES, systemExecFile, systemExecFileSync, systemTool } from './hostTools';
import { IsolationError } from './types';

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-tools-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const program = (directory: string, name: string, body = '#!/bin/sh\nexit 0\n'): string => {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
};

const exec = (tools: HostTools, name: string, args: string[], options: Parameters<HostTools['execFile']>[2] = {}) =>
  new Promise<{ error: Error | null; stdout: string; stderr: string }>((resolve) => tools.execFile(name, args, options, (error, stdout, stderr) => resolve({ error, stdout, stderr })));

describe('systemTool', () => {
  it('is a fixed absolute path for every system tool on macOS', () => {
    const names = ['df', 'chmod', 'ps', 'lsof', 'cp', 'env', 'open'] as const;
    expect(names.map((name) => systemTool(name, 'darwin')), 'the macOS locations').toEqual(['/bin/df', '/bin/chmod', '/bin/ps', '/usr/sbin/lsof', '/bin/cp', '/usr/bin/env', '/usr/bin/open']);
  });

  it('differs on Linux for lsof and the opener only', () => {
    expect([systemTool('lsof', 'linux'), systemTool('open', 'linux'), systemTool('df', 'linux')], 'the Linux locations').toEqual(['/usr/bin/lsof', '/usr/bin/xdg-open', '/bin/df']);
  });
});

describe('systemExecFile', () => {
  it('runs a tool with a fixed environment of the PATH of the system directories and a locale, in a directory that holds nothing', async () => {
    const stdout = await new Promise<string>((resolve, reject) => {
      systemExecFile('env', [], {}, (error, out) => (error === null ? resolve(out) : reject(error)));
    });
    expect(stdout.trim().split('\n').sort(), 'exactly these variables and no variable of the app').toEqual(['LC_ALL=C', `PATH=${SYSTEM_DIRECTORIES.join(':')}`]);
  });

  it('does not run a tool of the same name that the PATH of the app or the working directory holds', async () => {
    const marker = join(dir, 'marker');
    program(join(dir, 'bin'), 'df', `#!/bin/sh\ntouch '${marker}'\n`);
    const saved = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}:${saved ?? ''}`;
    try {
      const stdout = await new Promise<string>((resolve, reject) => systemExecFile('df', ['-P', dir], { cwd: join(dir, 'bin') }, (error, out) => (error === null ? resolve(out) : reject(error))));
      expect(stdout, 'the real df answered').toContain('Filesystem');
    } finally {
      process.env['PATH'] = saved;
    }
    expect(existsSync(marker), 'the planted df did not run').toBe(false);
  });

  it('gives the synchronous form the same environment and the same directory', () => {
    expect(systemExecFileSync('env', []).trim().split('\n').sort(), 'exactly these variables and no variable of the app').toEqual(['LC_ALL=C', `PATH=${SYSTEM_DIRECTORIES.join(':')}`]);
    expect(realpathSync(systemExecFileSync('env', ['pwd']).trim()), 'the working directory is the empty one').toBe(realpathSync(hostDirectory()));
  });

  it('reads the process table synchronously through the fixed path', () => {
    expect(systemExecFileSync('ps', ['-o', 'pid=', '-p', String(process.pid)]).trim(), 'the pid of this process').toBe(String(process.pid));
  });
});

describe('requireAbsoluteFile', () => {
  it('accepts an absolute program and refuses a name, a relative path and an empty one', () => {
    expect(() => requireAbsoluteFile({ file: '/usr/bin/env' }), 'an absolute path').not.toThrow();
    for (const file of ['env', './env', 'bin/env', '', '.']) expect(() => requireAbsoluteFile({ file }), `the program ${JSON.stringify(file)}`).toThrow(IsolationError);
  });
});

describe('hostDirectory', () => {
  it('is the empty system directory when there is one and the temporary directory otherwise', () => {
    expect(hostDirectory(dir), 'the directory it is given as the system one').toBe(dir);
    expect(hostDirectory(join(dir, 'absent')), 'a system without it').toBe(tmpdir());
  });
});

describe('HostTools lookup', () => {
  it('searches the trusted entries of the app PATH first, then the system directories, Homebrew and Docker Desktop', () => {
    const tools = new HostTools({ excluded: () => [], appPath: ['', 'bin', '.', join(dir, 'a'), '/usr/bin'].join(':') });
    expect(tools.directories(), 'the explicit list, in order, without relative and empty entries').toEqual([join(dir, 'a'), ...SYSTEM_DIRECTORIES, ...INSTALL_DIRECTORIES]);
  });

  it('finds a program on a trusted entry before one in a later directory', () => {
    const first = program(join(dir, 'first'), 'tool');
    program(join(dir, 'second'), 'tool');
    expect(new HostTools({ excluded: () => [], appPath: `${join(dir, 'first')}:${join(dir, 'second')}` }).find('tool'), 'the first entry').toBe(first);
  });

  it('finds a system program with no PATH at all', () => {
    expect(['/bin/sh', '/usr/bin/sh'], 'the system directory holds sh').toContain(new HostTools({ excluded: () => [], appPath: '' }).find('sh'));
  });

  it('drops relative and empty entries and the directories of the excluded set, and a link into one', () => {
    program(join(dir, 'agent', 'bin'), 'tool');
    const found = program(join(dir, 'safe'), 'tool');
    const path = [relative(process.cwd(), join(dir, 'agent', 'bin')), '', join(dir, 'agent', 'bin'), join(dir, 'safe')].join(':');
    expect(new HostTools({ appPath: path, excluded: () => [join(dir, 'agent')] }).find('tool'), 'only the safe entry').toBe(found);
    expect(new HostTools({ appPath: path, excluded: () => [] }).find('tool'), 'without the excluded set the agent entry is used').toBe(join(dir, 'agent', 'bin', 'tool'));
  });

  it('adds the directories of one launch to the excluded set', () => {
    program(join(dir, 'checkout', 'bin'), 'tool');
    const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'checkout', 'bin') });
    expect([tools.find('tool', [join(dir, 'checkout')]), tools.path([join(dir, 'checkout')]).split(':')[0]], 'the checkout entry is not used for this launch').toEqual([undefined, SYSTEM_DIRECTORIES[0]]);
  });

  it('checks a path with a directory part against the excluded set and makes a relative one absolute', () => {
    const file = program(join(dir, 'tools'), 'tool');
    const tools = new HostTools({ excluded: () => [join(dir, 'blocked')] });
    expect([tools.find(file), tools.find(relative(process.cwd(), file))], 'absolute and relative spelling').toEqual([file, file]);
    expect(new HostTools({ excluded: () => [join(dir, 'tools')] }).find(file), 'a path inside an excluded directory').toBeUndefined();
  });

  it('keeps a found program and checks it again before the next use', () => {
    const file = program(join(dir, 'bin'), 'tool');
    let excluded: string[] = [];
    const tools = new HostTools({ appPath: join(dir, 'bin'), excluded: () => excluded });
    expect(tools.find('tool'), 'found').toBe(file);
    rmSync(file);
    expect(tools.find('tool'), 'a removed file is not returned from memory').toBeUndefined();
    program(join(dir, 'bin'), 'tool');
    expect(tools.find('tool'), 'a program installed later is found').toBe(file);
    excluded = [join(dir, 'bin')];
    expect(tools.find('tool'), 'a directory that became excluded is not served from memory').toBeUndefined();
  });

  it('reads the PATH of the app at each lookup when none is given', () => {
    const file = program(join(dir, 'bin'), 'host-tools-probe');
    const saved = process.env['PATH'];
    const tools = new HostTools({ excluded: () => [] });
    try {
      process.env['PATH'] = join(dir, 'bin');
      expect(tools.find('host-tools-probe'), 'the PATH of the process now').toBe(file);
    } finally {
      process.env['PATH'] = saved;
    }
    expect(new HostTools({ excluded: () => [] }).find('host-tools-probe'), 'a new instance does not see the directory once the PATH is back').toBeUndefined();
  });
});

describe('HostTools: where the code of a program lives', () => {
  const excludedTools = (appPath: string, excluded: string[]): HostTools => new HostTools({ appPath, excluded: () => excluded, fixedDirectories: [] });

  it('refuses a link in a trusted directory that leads into an excluded directory, on the first call and on every later one', () => {
    const target = program(join(dir, 'agent', 'bin'), 'tool');
    mkdirSync(join(dir, 'safe'));
    symlinkSync(target, join(dir, 'safe', 'tool'));
    const tools = excludedTools(join(dir, 'safe'), [join(dir, 'agent')]);
    expect([tools.find('tool'), tools.find('tool'), tools.find('tool', [join(dir, 'unrelated')])], 'the link counts by its real path each time').toEqual([undefined, undefined, undefined]);
    expect(tools.shadowed('tool'), 'the link is the shadowed program').toBe(join(dir, 'safe', 'tool'));
    expect(tools.find(join(dir, 'safe', 'tool')), 'also when it is named by its path').toBeUndefined();
  });

  it('skips that link for a trusted program of the same name further on the list, and uses a link that leads to a trusted file', () => {
    const target = program(join(dir, 'agent', 'bin'), 'tool');
    mkdirSync(join(dir, 'safe'));
    symlinkSync(target, join(dir, 'safe', 'tool'));
    const real = program(join(dir, 'later'), 'tool');
    expect(excludedTools(`${join(dir, 'safe')}:${join(dir, 'later')}`, [join(dir, 'agent')]).find('tool'), 'the later directory').toBe(real);
    mkdirSync(join(dir, 'safe2'));
    symlinkSync(real, join(dir, 'safe2', 'tool'));
    expect(excludedTools(join(dir, 'safe2'), [join(dir, 'agent')]).find('tool'), 'a link to a file outside the excluded directories is used as it is').toBe(join(dir, 'safe2', 'tool'));
  });

  it('refuses an npm-style global link whose package lies in an excluded directory and takes one whose package does not', () => {
    program(join(dir, 'npm', 'lib', 'node_modules', 'pkg', 'dist'), 'cli.js', '#!/usr/bin/env node\n');
    mkdirSync(join(dir, 'npm', 'bin'), { recursive: true });
    symlinkSync('../lib/node_modules/pkg/dist/cli.js', join(dir, 'npm', 'bin', 'srt'));
    expect(excludedTools(join(dir, 'npm', 'bin'), [join(dir, 'npm', 'lib')]).find('srt'), 'the package is writable by an agent').toBeUndefined();
    expect(excludedTools(join(dir, 'npm', 'bin'), [join(dir, 'other')]).find('srt'), 'the package is not').toBe(join(dir, 'npm', 'bin', 'srt'));
  });

  /** A global directory like the one pnpm writes: the shim in `bin`, the package a link into the store. */
  const pnpmTree = (target: (cli: string) => string): { readonly bin: string; readonly store: string; readonly shim: string } => {
    const store = join(dir, 'pnpm', 'store', 'links', 'pkg-1');
    const cli = program(join(store, 'node_modules', 'pkg', 'dist'), 'cli.js', '#!/usr/bin/env node\n');
    mkdirSync(join(dir, 'pnpm', 'global', 'node_modules'), { recursive: true });
    symlinkSync(join(store, 'node_modules', 'pkg'), join(dir, 'pnpm', 'global', 'node_modules', 'pkg'));
    const shim = program(join(dir, 'pnpm', 'bin'), 'srt', `#!/bin/sh\nexec node "$basedir/../global/node_modules/pkg/dist/cli.js" "$@"\n# cmd-shim-target=${target(cli)}\n`);
    return { bin: join(dir, 'pnpm', 'bin'), store: join(dir, 'pnpm', 'store'), shim };
  };

  it('refuses a pnpm-style shim whose target lies in an excluded store, reached through the link of the global directory', () => {
    const { bin, store, shim } = pnpmTree(() => join(dir, 'pnpm', 'global', 'node_modules', 'pkg', 'dist', 'cli.js'));
    expect(excludedTools(bin, [store]).find('srt'), 'the code of srt lies in the store').toBeUndefined();
    expect(excludedTools(bin, [store]).shadowed('srt'), 'the shim is the shadowed program').toBe(shim);
    expect(excludedTools(bin, [join(dir, 'pnpm', 'elsewhere')]).find('srt'), 'a store that no agent writes is fine').toBe(shim);
  });

  it('reads a relative shim target against the directory of the link that was started as well, as a shim that does not resolve its links does', () => {
    const store = join(dir, 'store');
    program(join(store, 'pkg'), 'cli.js', '#!/usr/bin/env node\n');
    const shim = program(join(dir, 'real'), 'tool', '#!/bin/sh\n# cmd-shim-target=../pkg/cli.js\n');
    mkdirSync(join(dir, 'pkg'));
    mkdirSync(join(store, 'links'));
    symlinkSync(shim, join(store, 'links', 'tool'));
    expect(excludedTools(join(store, 'links'), [join(store, 'pkg')]).find('tool'), 'the target beside the link lies in the excluded store').toBeUndefined();
    expect(excludedTools(join(dir, 'real'), [join(store, 'pkg')]).find('tool'), 'started from its real directory the target is the trusted one').toBe(shim);
  });

  it('reads the target of a shim that names it relative to the real directory of the shim', () => {
    const { bin, store, shim } = pnpmTree(() => '../global/node_modules/pkg/dist/cli.js');
    expect(excludedTools(bin, [store]).find('srt'), 'the relative target resolves to the store').toBeUndefined();
    expect(excludedTools(bin, [join(dir, 'pnpm', 'elsewhere')]).find('srt'), 'and is fine when the store is not excluded').toBe(shim);
  });

  it('refuses the shim when the shim itself lies in an excluded directory, whatever its target is', () => {
    const { bin, shim } = pnpmTree((cli) => cli);
    expect(excludedTools(bin, [bin]).find('srt'), 'the shim in the writable directory').toBeUndefined();
    expect(shim.startsWith(bin), 'the shim is in that directory').toBe(true);
  });

  it('does not read a large file for a shim line and does not fail on a file it cannot read', () => {
    const store = join(dir, 'store');
    mkdirSync(store);
    const large = program(join(dir, 'large'), 'tool', `#!/bin/sh\n${'# padding\n'.repeat(3000)}# cmd-shim-target=${join(store, 'cli.js')}\n`);
    expect(excludedTools(join(dir, 'large'), [store]).find('tool'), 'a file larger than a shim is taken for a program, not a shim').toBe(large);
    const unreadable = program(join(dir, 'unreadable'), 'tool');
    chmodSync(unreadable, 0o111);
    expect(excludedTools(join(dir, 'unreadable'), [store]).find('tool'), 'it counts by its place').toBe(unreadable);
  });

  it('refuseHidden throws when the first file of that name on the PATH of the host-side process is a link into an excluded directory', () => {
    const planted = program(join(dir, 'agent', 'bin'), 'node');
    mkdirSync(join(dir, 'safe'));
    symlinkSync(planted, join(dir, 'safe', 'node'));
    program(join(dir, 'later'), 'node');
    const tools = excludedTools(`${join(dir, 'safe')}:${join(dir, 'later')}`, [join(dir, 'agent')]);
    expect(tools.find('node'), 'find would take the later node').toBe(join(dir, 'later', 'node'));
    expect(() => tools.refuseHidden('node', [], 'the program that runs the sandbox runtime'), 'the shell of the shim would take the link first').toThrow('runs code that lies in one');
    const refusal = (() => { try { tools.refuseHidden('node'); } catch (error) { return error as IsolationError; } return undefined; })();
    expect(refusal?.detail, 'the detail is the link').toBe(join(dir, 'safe', 'node'));
  });
});

describe('HostTools and a directory with the name of a program', () => {
  it('takes it for no program, as a shell does, and judges the file that a shell finds after it on the PATH', () => {
    const directory = join(dir, 'first', 'node');
    mkdirSync(directory, { recursive: true });
    const planted = program(join(dir, 'agent'), 'node');
    mkdirSync(join(dir, 'safe'));
    symlinkSync(planted, join(dir, 'safe', 'node'));
    const tools = new HostTools({ appPath: `${join(dir, 'first')}:${join(dir, 'safe')}`, excluded: () => [join(dir, 'agent')], fixedDirectories: [] });
    expect([tools.find('node'), tools.find(directory)], 'the directory by its name and by its path').toEqual([undefined, undefined]);
    expect(() => tools.refuseHidden('node', [], 'the program that runs the sandbox runtime'), 'a shim would start the link after the directory').toThrow('runs code that lies in one');
    const trusted = program(join(dir, 'later'), 'node');
    expect(new HostTools({ appPath: `${join(dir, 'first')}:${join(dir, 'later')}`, excluded: () => [], fixedDirectories: [] }).find('node'), 'a trusted file after the directory').toBe(trusted);
  });
});

describe('HostTools and the firmlinks of the data volume', () => {
  const dataVolume = process.platform === 'darwin' && existsSync('/System/Volumes/Data/private');
  const viaData = (path: string): string => `/System/Volumes/Data${path.startsWith('/private/') ? path : `/private${path}`}`;

  it.skipIf(!dataVolume)('drops an app PATH entry and refuses a configured program that reach an excluded directory through /System/Volumes/Data', () => {
    const planted = program(join(dir, 'agent', 'bin'), 'srt');
    const trusted = program(join(dir, 'trusted'), 'srt');
    const tools = new HostTools({ appPath: `${viaData(join(dir, 'agent', 'bin'))}:${join(dir, 'trusted')}`, excluded: () => [join(dir, 'agent')], fixedDirectories: [] });
    expect(tools.find('srt'), 'the entry through the data volume is skipped').toBe(trusted);
    expect(tools.find(viaData(planted)), 'a configured path through the data volume is refused').toBeUndefined();
    expect(tools.shadowed(viaData(planted)), 'and named as shadowed').toBe(viaData(planted));
  });

  it.skipIf(!dataVolume)('drops an app PATH entry that is a link whose target is spelled through /System/Volumes/Data', () => {
    program(join(dir, 'agent', 'bin'), 'srt');
    const trusted = program(join(dir, 'trusted'), 'srt');
    symlinkSync(viaData(join(dir, 'agent', 'bin')), join(dir, 'entry'));
    const tools = new HostTools({ appPath: `${join(dir, 'entry')}:${join(dir, 'trusted')}`, excluded: () => [join(dir, 'agent')], fixedDirectories: [] });
    expect(tools.find('srt'), 'the entry resolves to the excluded directory through the data volume and is skipped').toBe(trusted);
  });
});

describe('HostTools and a directory of the set that changes', () => {
  it('compares a directory of the set by what it is at the next lookup, once it was replaced by a link', async () => {
    mkdirSync(join(dir, 'row'));
    const tool = program(join(dir, 'target', 'bin'), 'tool');
    const tools = new HostTools({ appPath: join(dir, 'target', 'bin'), excluded: () => [join(dir, 'row')], fixedDirectories: [] });
    expect(tools.find('tool'), 'the directory of the set is empty: the program is found').toBe(tool);
    await Promise.resolve();
    rmSync(join(dir, 'row'), { recursive: true });
    symlinkSync(join(dir, 'target'), join(dir, 'row'));
    await Promise.resolve();
    expect(tools.find('tool'), 'the directory of the set now leads to the program: it is refused').toBeUndefined();
  });
});

describe('HostTools.refuseBeside', () => {
  const tools = (excluded: string[]): HostTools => new HostTools({ appPath: '/usr/bin', excluded: () => excluded, fixedDirectories: [] });

  it('refuses a node beside the real file of a shim when it leads into an excluded directory, also when the shim is reached through a link', () => {
    const planted = program(join(dir, 'agent'), 'node');
    const shim = program(join(dir, 'shims'), 'srt');
    symlinkSync(planted, join(dir, 'shims', 'node'));
    mkdirSync(join(dir, 'linked'));
    symlinkSync(shim, join(dir, 'linked', 'srt'));
    for (const file of [shim, join(dir, 'linked', 'srt')]) {
      const refusal = (() => { try { tools([join(dir, 'agent')]).refuseBeside(file, 'node', [], 'the program that runs the sandbox runtime'); } catch (error) { return error as IsolationError; } return undefined; })();
      expect(refusal?.message, `${file}: the fixed reason`).toBe('the program that runs the sandbox runtime (node) exists only in a directory that an agent may write, or runs code that lies in one, so it was not started');
      expect(refusal?.detail, `${file}: the detail is the node in the real directory of the shim`).toBe(join(dir, 'shims', 'node'));
    }
  });

  it('refuses a node beside the link that was started, which a shim that does not resolve its links runs, while the link directory is not on the PATH', () => {
    const planted = program(join(dir, 'agent'), 'node');
    const shim = program(join(dir, 'shims'), 'srt');
    mkdirSync(join(dir, 'linked'));
    symlinkSync(shim, join(dir, 'linked', 'srt'));
    symlinkSync(planted, join(dir, 'linked', 'node'));
    const refusal = (() => { try { tools([join(dir, 'agent')]).refuseBeside(join(dir, 'linked', 'srt'), 'node', [], 'the program that runs the sandbox runtime'); } catch (error) { return error as IsolationError; } return undefined; })();
    expect(refusal?.detail, 'the node beside the link as it is spelled').toBe(join(dir, 'linked', 'node'));
    expect(() => tools([join(dir, 'agent')]).refuseBeside(shim, 'node'), 'started by its real path the shim does not see that node').not.toThrow();
  });

  it('accepts a node beside the shim that lies outside the excluded directories, no node there, and a file that does not exist', () => {
    const shim = program(join(dir, 'shims'), 'srt');
    expect(() => tools([join(dir, 'agent')]).refuseBeside(shim, 'node'), 'no node beside the shim').not.toThrow();
    program(join(dir, 'shims'), 'node');
    expect(() => tools([join(dir, 'agent')]).refuseBeside(shim, 'node'), 'a trusted node beside it').not.toThrow();
    expect(() => tools([join(dir, 'shims')]).refuseBeside(join(dir, 'missing', 'srt'), 'node'), 'a missing file').not.toThrow();
  });
});

describe('HostTools.require', () => {
  it('names a missing program with a fixed text', () => {
    const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'none') });
    expect(() => tools.require('host-tools-missing', [], 'the sandbox runtime'), 'the reason').toThrow('the sandbox runtime (host-tools-missing) was not found as an executable on the trusted PATH of the app');
  });

  it('refuses a program that exists only where an agent may write, with a reason that names no path and the path in the detail', () => {
    const planted = program(join(dir, 'agent', 'bin'), 'srt');
    const tools = new HostTools({ appPath: join(dir, 'agent', 'bin'), excluded: () => [join(dir, 'agent')], fixedDirectories: [] });
    let error: unknown;
    try {
      tools.require('srt', [], 'the sandbox runtime');
    } catch (thrown) {
      error = thrown;
    }
    expect(error, 'an isolation error').toBeInstanceOf(IsolationError);
    expect((error as IsolationError).message, 'the reason states the rule').toBe('the sandbox runtime (srt) exists only in a directory that an agent may write, or runs code that lies in one, so it was not started');
    expect((error as IsolationError).message.includes(dir), 'the reason holds no path').toBe(false);
    expect((error as IsolationError).detail, 'the detail names the file').toBe(planted);
  });

  it('names an absolute program by its role and base name, with the configured path in the detail only, for a program in an excluded directory and for a missing one', () => {
    const planted = program(join(dir, 'agent', 'bin'), 'srt');
    const tools = new HostTools({ excluded: () => [join(dir, 'agent')], fixedDirectories: [] });
    const refused = (() => { try { tools.require(planted, [], 'the sandbox runtime'); } catch (error) { return error as IsolationError; } return undefined; })();
    expect([refused?.message, refused?.message.includes('/'), refused?.detail], 'role and base name, no slash, the path in the detail').toEqual(['the sandbox runtime (srt) exists only in a directory that an agent may write, or runs code that lies in one, so it was not started', false, planted]);
    const missing = join(dir, 'nowhere', 'srt');
    const absent = (() => { try { tools.require(missing, [], 'the sandbox runtime'); } catch (error) { return error as IsolationError; } return undefined; })();
    expect([absent?.message, absent?.detail], 'a fixed text for the configured path, which is never looked up on a PATH').toEqual(['the sandbox runtime (srt) is not an executable file at the configured path', missing]);
  });

  it('refuseHidden throws for a hidden program and is silent for a missing one and for one that a trusted directory holds', () => {
    program(join(dir, 'agent'), 'node');
    program(join(dir, 'safe'), 'trusted');
    const tools = new HostTools({ appPath: `${join(dir, 'agent')}:${join(dir, 'safe')}`, excluded: () => [join(dir, 'agent')], fixedDirectories: [] });
    expect(() => tools.refuseHidden('node'), 'only in the excluded directory').toThrow('exists only in a directory that an agent may write');
    expect(() => tools.refuseHidden('host-tools-missing'), 'not anywhere').not.toThrow();
    expect(() => tools.refuseHidden('trusted'), 'in a trusted directory').not.toThrow();
  });

  it('launch gives the file and a PATH of the trusted entries and the system directories', () => {
    const file = program(join(dir, 'bin'), 'tool');
    const launch = new HostTools({ excluded: () => [], appPath: ['', join(dir, 'bin'), '.'].join(':') }).launch('tool');
    expect(launch, 'file and PATH').toEqual({ file, path: [join(dir, 'bin'), ...SYSTEM_DIRECTORIES].join(':') });
  });
});

describe('HostTools.execFile', () => {
  it('starts the program that the module found with the trusted PATH and a working directory that holds nothing, whatever the environment says', async () => {
    program(join(dir, 'bin'), 'show', '#!/bin/sh\nprintf "%s|%s|%s" "$PATH" "$PWD" "$KEPT"\n');
    const tools = new HostTools({ excluded: () => [], appPath: ['', '.', join(dir, 'bin')].join(':') });
    const { error, stdout } = await exec(tools, 'show', [], { env: { PATH: '.:bin:', KEPT: 'yes' } });
    expect(error, 'no error').toBeNull();
    expect(stdout.split('|')[0], 'the PATH of the process is the trusted one').toBe([join(dir, 'bin'), ...SYSTEM_DIRECTORIES].join(':'));
    expect(realpathSync(stdout.split('|')[1]!), 'the working directory is the empty one').toBe(realpathSync(hostDirectory()));
    expect(stdout.split('|')[2], 'the other variables of the caller stay').toBe('yes');
  });

  it('does not run a program of the working directory or of a relative PATH entry', async () => {
    const marker = join(dir, 'marker');
    program(join(dir, 'work'), 'tool', `#!/bin/sh\ntouch '${marker}'\n`);
    const tools = new HostTools({ excluded: () => [], appPath: ['', '.', 'bin'].join(':') });
    const { error } = await exec(tools, 'tool', [], { cwd: join(dir, 'work'), env: { PATH: '.:bin' } });
    expect(error, 'the program is not found').toBeInstanceOf(IsolationError);
    expect(existsSync(marker), 'nothing ran').toBe(false);
  });

  describe('the child it returns', () => {
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it('lets the caller read the output while the program runs and end it by its own handle', async () => {
      const pidFile = join(dir, 'pid');
      program(join(dir, 'bin'), 'keeper', `#!/bin/sh\necho $$ > '${pidFile}'\necho ready\nexec sleep 300\n`);
      const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'bin'), fixedDirectories: [] });
      try {
        let finish: (error: Error | null) => void = () => undefined;
        const finished = new Promise<Error | null>((resolve) => {
          finish = resolve;
        });
        const child = tools.execFile('keeper', [], { timeout: 60_000 }, (error) => finish(error));
        expect(child, 'the child process is returned').toBeDefined();
        if (child === undefined) return;
        const pid = child.pid ?? 0;
        const line = await new Promise<string>((resolve) => child.stdout?.once('data', (chunk: unknown) => resolve(String(chunk))));
        expect(line, 'a line arrived while the program still runs').toBe('ready\n');
        expect([child.exitCode, child.signalCode], 'the program is still running').toEqual([null, null]);
        expect(Number(readFileSync(pidFile, 'utf8')), 'the handle is the process of the program').toBe(pid);
        child.kill();
        const error = await finished;
        expect((error as { signal?: string } | null)?.signal, 'the program ended by the signal of kill').toBe('SIGTERM');
        expect(alive(pid), 'the process is gone').toBe(false);
      } finally {
        if (existsSync(pidFile)) {
          const recorded = Number(readFileSync(pidFile, 'utf8'));
          if (Number.isInteger(recorded) && recorded > 1 && alive(recorded)) process.kill(recorded);
        }
      }
    });

    it('returns the child of a buffer call too', async () => {
      program(join(dir, 'bin'), 'bytes', '#!/bin/sh\nprintf "a"\n');
      const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'bin'), fixedDirectories: [] });
      const child = await new Promise<ReturnType<HostTools['execFileBuffer']>>((resolve) => {
        const started = tools.execFileBuffer('bytes', [], {}, () => resolve(started));
      });
      expect(typeof child?.pid, 'the child process is returned').toBe('number');
    });

    it('returns no child for a program that is not found', async () => {
      const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'none'), fixedDirectories: [] });
      const done = new Promise<Error | null>((resolve) => {
        const child = tools.execFile('host-tools-missing', [], {}, (error) => resolve(error));
        expect(child, 'no process was started').toBeUndefined();
      });
      expect(await done, 'the error goes to the callback').toBeInstanceOf(IsolationError);
    });
  });

  it('reports a program that is not found through the callback, after the call returns', async () => {
    const order: string[] = [];
    const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'none') });
    const done = new Promise<void>((resolve) => tools.execFile('host-tools-missing', [], {}, () => { order.push('callback'); resolve(); }));
    order.push('returned');
    await done;
    expect(order, 'the callback is not called before the call returns').toEqual(['returned', 'callback']);
  });

  it('hands an empty buffer to the callback of a failed start of a buffer call', async () => {
    const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'none') });
    const result = await new Promise<{ stdout: Buffer; stderr: Buffer }>((resolve) => tools.execFileBuffer('host-tools-missing', [], {}, (_error, stdout, stderr) => resolve({ stdout, stderr })));
    expect([result.stdout.length, result.stderr.length], 'two empty buffers').toEqual([0, 0]);
  });

  it('returns the bytes of a buffer call unchanged', async () => {
    program(join(dir, 'bin'), 'bytes', '#!/bin/sh\nprintf "\\377\\376a"\n');
    const bytes = await new Promise<Buffer>((resolve) => new HostTools({ excluded: () => [], appPath: join(dir, 'bin') }).execFileBuffer('bytes', [], {}, (_error, stdout) => resolve(stdout)));
    expect([...bytes], 'the bytes, not decoded text').toEqual([0xff, 0xfe, 0x61]);
  });

  it('run resolves with the text and rejects with the error and the error output of a failing program', async () => {
    program(join(dir, 'bin'), 'ok', '#!/bin/sh\necho out\n');
    program(join(dir, 'bin'), 'bad', '#!/bin/sh\necho oops >&2\nexit 3\n');
    const tools = new HostTools({ excluded: () => [], appPath: join(dir, 'bin') });
    expect((await tools.run('ok', [])).stdout, 'the output').toBe('out\n');
    await expect(tools.run('bad', []), 'a failing program').rejects.toMatchObject({ code: 3, stderr: 'oops\n' });
  });

  it('starts a program that is given as a path with the same environment', async () => {
    const file = program(join(dir, 'tools'), 'show', '#!/bin/sh\nprintf "%s" "$PATH"\n');
    const { stdout } = await exec(new HostTools({ excluded: () => [], appPath: '/usr/bin' }), file, []);
    expect(stdout, 'the trusted PATH').toBe(['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'));
  });

  it('adds the directories of the call to the excluded set', async () => {
    const marker = join(dir, 'marker');
    program(join(dir, 'checkout'), 'tool', `#!/bin/sh\ntouch '${marker}'\n`);
    const { error } = await exec(new HostTools({ appPath: join(dir, 'checkout'), excluded: () => [] }), 'tool', [], { excluded: [join(dir, 'checkout')] });
    expect([error instanceof IsolationError, existsSync(marker)], 'refused and not run').toEqual([true, false]);
  });
});

describe('the shared instance', () => {
  it('excludes the directories that hold no program for any profile before the profile process sets it: the defaults of srt', () => {
    const saved = process.env['PATH'];
    process.env['PATH'] = ['/tmp/claude/bin', '/private/tmp/claude/bin', '/usr/bin'].join(':');
    try {
      expect(hostTools().directories(), 'the directories that srt makes writable whatever its settings say are not searched').not.toEqual(expect.arrayContaining(['/tmp/claude/bin']));
      expect(hostTools().directories(), 'nor the same one spelled through the link of macOS').not.toEqual(expect.arrayContaining(['/private/tmp/claude/bin']));
      expect(hostTools().directories(), 'a system directory is').toContain('/usr/bin');
    } finally {
      process.env['PATH'] = saved;
    }
  });

  it('is replaced for the process and put back', () => {
    const before = hostTools();
    const mine = new HostTools({ excluded: () => [] });
    const restore = setHostTools(mine);
    expect(hostTools(), 'the instance that was set').toBe(mine);
    restore();
    expect(hostTools(), 'the previous one again').toBe(before);
  });

  it('is not replaced back by a restore that comes after another set', () => {
    const before = hostTools();
    const restoreFirst = setHostTools(new HostTools({ excluded: () => [] }));
    const second = new HostTools({ excluded: () => [] });
    const restoreSecond = setHostTools(second);
    restoreFirst();
    expect(hostTools(), 'the second instance stays while it is set').toBe(second);
    restoreSecond();
    restoreFirst();
    setHostTools(before);
  });
});
