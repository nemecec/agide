import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GuardRaceError, NodePathGuard, type GuardHooks, type GuardStep } from './NodePathGuard';
import { NodeMountFixture } from './nodeMountFixture';
import type { MountRoot } from './types';

const makeFifo = (path: string): void => void execFileSync('/usr/bin/mkfifo', [path]);

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const LIMIT = 1024 * 1024;

let fx: NodeMountFixture;
beforeEach(() => {
  fx = new NodeMountFixture({ makeFifo });
});
afterEach(() => {
  fx.dispose();
});

async function rootOf(path: string, showHidden = false): Promise<MountRoot> {
  const identity = await new NodePathGuard().identity(path);
  if (identity === undefined) throw new Error(`no root at ${path}`);
  return { realPath: identity.realPath, device: identity.device, inode: identity.inode, showHidden };
}

/**
 * A parent directory `sub` of the root that the hooks swap for a link to `outside` and back at the named steps of one
 * operation. Each step maps to what happens at its first, second, ... run; the last one repeats. `out` puts the link in
 * place, `in` puts the directory back, `stay` leaves the state as it is.
 */
type Move = 'out' | 'in' | 'stay';
type Plan = Partial<Record<GuardStep | 'beforeOpen' | 'beforeSecondResolve' | 'beforeListChecked', readonly Move[]>>;

function attack(root: string, outside: string, plan: Plan): GuardHooks {
  const sub = `${root}/sub`;
  const away = `${root}/sub-away`;
  const seen = new Map<string, number>();
  const act = (step: keyof Plan): void => {
    const run = seen.get(step) ?? 0;
    seen.set(step, run + 1);
    const moves = plan[step];
    const move = moves?.[Math.min(run, moves.length - 1)] ?? 'stay';
    const linked = lstatSync(sub).isSymbolicLink();
    if (move === 'out' && !linked) {
      renameSync(sub, away);
      symlinkSync(outside, sub);
    } else if (move === 'in' && linked) {
      rmSync(sub);
      renameSync(away, sub);
    }
  };
  return { between: (step) => act(step), beforeOpen: () => act('beforeOpen'), beforeSecondResolve: () => act('beforeSecondResolve'), beforeListChecked: () => act('beforeListChecked') };
}

/** The swap that lands between every pair of calls of a checked read: the link stands for each `lstat` and the open, the directory for each resolve. */
const READ_THROUGH: Plan = {
  'read:resolved': ['out'],
  beforeSecondResolve: ['in'],
  'read:resolved-again': ['out'],
  'read:identity-checked': ['in'],
  'read:after-read': ['in'],
};

/** The same for a listing: the link stands for the `readdir` and each `lstat` of the directory, the directory for each resolve. */
const LIST_THROUGH: Plan = {
  'list:resolved': ['out'],
  beforeListChecked: ['in'],
  'list:resolved-again': ['out'],
  'list:identity-checked': ['in'],
};

/** A volume that treats `A` and `a` as one name, and one that treats the composed and decomposed spelling of a letter alike. */
function probeVolume(): { readonly caseInsensitive: boolean; readonly normalizationInsensitive: boolean } {
  const dir = mkdtempSync(join(fx.base, 'probe-'));
  writeFileSync(join(dir, 'probe-a'), '');
  writeFileSync(join(dir, 'café'), '');
  return { caseInsensitive: existsSync(join(dir, 'PROBE-A')), normalizationInsensitive: existsSync(join(dir, 'café')) };
}

describe('NodePathGuard.resolve', () => {
  it('answers real paths of files and directories, and refuses a path that is absolute, leaves the root or holds a NUL byte before it looks at the disk', async () => {
    const root = fx.root('paths');
    fx.file(`${root}/a.md`, 'a');
    fx.file(`${root}/sub/b.md`, 'b');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    expect(guard.resolve(r, 'a.md'), 'a file').toEqual({ ok: true, real: `${root}/a.md`, kind: 'file' });
    expect(guard.resolve(r, 'sub/b.md'), 'a file below a directory').toEqual({ ok: true, real: `${root}/sub/b.md`, kind: 'file' });
    expect(guard.resolve(r, ''), 'the root itself').toEqual({ ok: true, real: root, kind: 'directory' });
    expect(guard.resolve(r, 'sub/..'), 'a step down and back up').toEqual({ ok: true, real: root, kind: 'directory' });
    expect(guard.resolve(r, '/etc/hosts'), 'an absolute path').toEqual({ ok: false, reason: 'absolute' });
    expect(guard.resolve(r, '../x'), 'above the root').toEqual({ ok: false, reason: 'escapes' });
    expect(guard.resolve(r, 'sub/../../x'), 'above the root after a step down').toEqual({ ok: false, reason: 'escapes' });
    expect(guard.resolve(r, 'a\u0000b'), 'a NUL byte').toEqual({ ok: false, reason: 'escapes' });
    expect(guard.resolve(r, 'nope.md'), 'nothing there').toEqual({ ok: false, reason: 'missing' });
  });

  it('does not take a sibling directory whose name starts with the root name for a path inside the root', async () => {
    const root = fx.root('inside');
    const sibling = `${root}-evil`;
    fx.file(`${sibling}/secret.md`, 'secret');
    fx.link(`${root}/out.md`, `${sibling}/secret.md`);
    const guard = new NodePathGuard();
    expect(guard.resolve(await rootOf(root), 'out.md'), 'a link into a directory that shares the root name as a prefix').toEqual({ ok: false, reason: 'leaves_mount' });
  });

  it('refuses links that leave the root, chains that end outside, dangling links and a link to a device, and follows links inside', async () => {
    const root = fx.root('links');
    const outside = fx.root('outside');
    fx.file(`${outside}/secret.md`, 'secret');
    fx.dir(`${outside}/dir`);
    fx.file(`${root}/real.md`, 'real');
    fx.dir(`${root}/real-dir`);
    fx.file(`${root}/real-dir/x.md`, 'x');
    fx.link(`${root}/in.md`, 'real.md');
    fx.link(`${root}/in-dir`, 'real-dir');
    fx.link(`${root}/out-file`, `${outside}/secret.md`);
    fx.link(`${root}/out-dir`, `${outside}/dir`);
    fx.link(`${root}/hop-1`, 'hop-2');
    fx.link(`${root}/hop-2`, `${outside}/secret.md`);
    fx.link(`${root}/dangling`, 'nothing');
    fx.link(`${root}/zero`, '/dev/zero');
    fx.link(`${root}/loop-a`, 'loop-b');
    fx.link(`${root}/loop-b`, 'loop-a');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    const reason = (path: string): string => {
      const resolved = guard.resolve(r, path);
      return resolved.ok ? 'ok' : resolved.reason;
    };
    expect(guard.resolve(r, 'in.md'), 'a link to a file inside names the target').toEqual({ ok: true, real: `${root}/real.md`, kind: 'file' });
    expect(guard.resolve(r, 'in-dir/x.md'), 'a path through a linked directory inside').toEqual({ ok: true, real: `${root}/real-dir/x.md`, kind: 'file' });
    expect(reason('out-file'), 'a link to a file outside').toBe('leaves_mount');
    expect(reason('out-dir'), 'a link to a directory outside').toBe('leaves_mount');
    expect(reason('hop-1'), 'a chain that ends outside').toBe('leaves_mount');
    expect(reason('zero'), 'a link to /dev/zero').toBe('leaves_mount');
    expect(reason('dangling'), 'a dangling link').toBe('missing');
    expect(reason('loop-a'), 'a link chain that never ends').toBe('missing');
  });

  it('refuses a FIFO as no regular file and a file with a second hard link to an agent only', async () => {
    const root = fx.root('types');
    fx.fifo(`${root}/pipe`);
    fx.file(`${root}/a.md`, 'shared');
    fx.hardLink(`${root}/b.md`, `${root}/a.md`);
    fx.file(`${root}/solo.md`, 'solo');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    expect(guard.resolve(r, 'pipe'), 'a FIFO').toEqual({ ok: false, reason: 'not_regular' });
    expect(guard.resolve(r, 'a.md', { agent: true }), 'a hard link, for an agent').toEqual({ ok: false, reason: 'hard_link' });
    expect(guard.resolve(r, 'a.md'), 'the same file, for the user').toMatchObject({ ok: true, kind: 'file' });
    expect(guard.resolve(r, 'solo.md', { agent: true }), 'a file with one name, for an agent').toMatchObject({ ok: true });
  });

  it('applies the hidden rule to every component of the requested path and of the real path below the root', async () => {
    const root = fx.root('hidden');
    fx.file(`${root}/.env`, 'T');
    fx.file(`${root}/.git/config`, 'c');
    fx.file(`${root}/visible/note.md`, 'n');
    fx.link(`${root}/notes.md`, '.env');
    fx.link(`${root}/gitdir`, '.git');
    fx.dir(`${root}/node_modules`);
    const guard = new NodePathGuard();
    const hiding = await rootOf(root, false);
    const showing = await rootOf(root, true);
    const reason = (r: MountRoot, path: string): string => {
      const resolved = guard.resolve(r, path);
      return resolved.ok ? 'ok' : resolved.reason;
    };
    expect(reason(hiding, '.env'), 'a dot name').toBe('hidden');
    expect(reason(hiding, 'node_modules'), 'a name of the fixed list').toBe('hidden');
    expect(reason(hiding, '.git/config'), 'a hidden directory in the path').toBe('hidden');
    expect(reason(hiding, 'notes.md'), 'a visible link to a hidden file').toBe('hidden');
    expect(reason(hiding, 'gitdir/config'), 'a visible link to a hidden directory').toBe('hidden');
    expect(reason(hiding, 'visible/note.md'), 'a visible path').toBe('ok');
    expect(reason(showing, 'notes.md'), 'the same link when hidden files are shown').toBe('ok');
    expect(reason(showing, '.git/config'), 'a hidden directory when shown').toBe('ok');
  });

  it('refuses a root whose directory was replaced by another one since its identity was taken', async () => {
    const root = fx.root('replaced');
    const r = await rootOf(root);
    fx.remove(root);
    fx.dir(root);
    expect(new NodePathGuard().resolve(r, ''), 'a different directory at the same path').toEqual({ ok: false, reason: 'changed' });
    fx.remove(root);
    expect(new NodePathGuard().resolve(r, ''), 'nothing at the path').toEqual({ ok: false, reason: 'missing' });
  });

  it('answers a refusal, and throws nothing, when the lstat of the root fails for another reason than a missing path', async () => {
    const guard = new NodePathGuard();
    const cases: [string, (parent: string, away: string) => () => void][] = [
      [
        'no right to search the parent (EACCES)',
        (parent) => {
          chmodSync(parent, 0o000);
          return () => chmodSync(parent, 0o700);
        },
      ],
      [
        'a parent that became a link to itself (ELOOP)',
        (parent, away) => {
          renameSync(parent, away);
          symlinkSync(parent, parent);
          return () => {
            rmSync(parent);
            renameSync(away, parent);
          };
        },
      ],
      [
        'a parent that became a file (ENOTDIR)',
        (parent, away) => {
          renameSync(parent, away);
          writeFileSync(parent, '');
          return () => {
            rmSync(parent);
            renameSync(away, parent);
          };
        },
      ],
    ];
    for (const [label, spoil] of cases) {
      if (label.includes('EACCES') && process.getuid?.() === 0) continue;
      const parent = fx.root(`quiet-${label.slice(-7, -1)}`);
      const root = `${parent}/vault`;
      fx.file(`${root}/a.md`, 'a');
      const r = await rootOf(root);
      const restore = spoil(parent, `${parent}-away`);
      try {
        expect(guard.resolve(r, 'a.md'), `resolve with ${label}`).toEqual({ ok: false, reason: 'missing' });
        expect(guard.resolve(r, ''), `resolve of the root with ${label}`).toEqual({ ok: false, reason: 'missing' });
        const read = await guard.readText(r, 'a.md', LIMIT, { agent: true });
        expect(read, `readText with ${label}`).toEqual({ ok: false, reason: 'missing' });
      } finally {
        restore();
      }
      expect(guard.resolve(r, 'a.md'), `resolve after the parent was restored (${label})`).toEqual({ ok: true, real: `${root}/a.md`, kind: 'file' });
    }
  });

  it('opens the one file of a file mount through the empty path, and keeps it a mount after an atomic save replaced it', async () => {
    const root = fx.root('single');
    fx.file(`${root}/only.md`, 'one');
    const guard = new NodePathGuard();
    const r = await rootOf(`${root}/only.md`);
    expect(guard.resolve(r, ''), 'the file itself').toEqual({ ok: true, real: `${root}/only.md`, kind: 'file' });
    expect(guard.resolve(r, 'other'), 'a path below a file').toEqual({ ok: false, reason: 'missing' });
    const written = await guard.writeText(r, '', 'two', sha('one'), LIMIT);
    expect(written, 'a save replaces the file by a new one').toEqual({ ok: true, sha256: sha('two') });
    expect(guard.resolve(r, ''), 'the root is still the file').toMatchObject({ ok: true, kind: 'file' });
    expect((await guard.readText(r, '', LIMIT)).ok, 'and it reads').toBe(true);
  });
});

describe('where the volume and the platform differ', () => {
  it('returns the real path for a root given through a link, which is /tmp and /var on macOS', async () => {
    const root = fx.root('real');
    const alias = `${root}-alias`;
    symlinkSync(root, alias);
    const identity = await new NodePathGuard().identity(alias);
    expect(identity?.realPath, 'the real path is the root').toBe(root);
    const viaTmp = mkdtempSync(join(tmpdir(), 'agide-guard-real-'));
    try {
      const identityOfTmp = await new NodePathGuard().identity(viaTmp);
      expect(identityOfTmp?.realPath, 'the temporary directory resolves to its real spelling (/private/var on macOS)').toBe(realpathSync.native(viaTmp));
    } finally {
      rmSync(viaTmp, { recursive: true, force: true });
    }
  });

  it('answers the spelling on disk for a name given in another case, on a volume that ignores case', async () => {
    const volume = probeVolume();
    const root = fx.root('case');
    fx.file(`${root}/a.md`, 'a');
    fx.file(`${root}/node_modules/x.md`, 'x');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    const upper = guard.resolve(r, 'A.MD');
    if (volume.caseInsensitive) {
      expect(upper, 'the real path has the case of the name on disk').toEqual({ ok: true, real: `${root}/a.md`, kind: 'file' });
      expect(guard.resolve(r, 'NODE_MODULES/x.md'), 'a hidden name in another case is hidden by its real path').toEqual({ ok: false, reason: 'hidden' });
    } else expect(upper, 'on a volume that tells the cases apart the other spelling is another name').toEqual({ ok: false, reason: 'missing' });
  });

  it('resolves the composed and the decomposed spelling of a letter to the stored one on a volume that ignores the difference', async () => {
    const volume = probeVolume();
    const root = fx.root('nfc');
    fx.file(`${root}/café.md`, 'composed');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    const decomposed = guard.resolve(r, 'café.md');
    if (volume.normalizationInsensitive) expect(decomposed.ok, 'the other spelling finds the file').toBe(true);
    else expect(decomposed, 'on a volume that stores names as given the other spelling is another name').toEqual({ ok: false, reason: 'missing' });
    const listed = await guard.list(r, '');
    expect(listed.ok && listed.entries.map((entry) => entry.name.normalize('NFC')), 'the listing has the name').toEqual(['café.md']);
  });
});

describe('NodePathGuard.readText', () => {
  it('reads the text with its hash, size and modification time, keeps a byte order mark and an empty file', async () => {
    const root = fx.root('read');
    fx.file(`${root}/a.md`, '﻿héllo');
    fx.file(`${root}/empty.txt`, '');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    const read = await guard.readText(r, 'a.md', LIMIT);
    expect(read.ok && read.text, 'the text with its mark').toBe('﻿héllo');
    expect(read.ok && read.sha256, 'the hash of the bytes').toBe(sha('﻿héllo'));
    expect(read.ok && read.size, 'the size in bytes').toBe(Buffer.byteLength('﻿héllo'));
    expect(read.ok && read.mtimeMs, 'the time the file has').toBe(statSync(`${root}/a.md`).mtimeMs);
    expect(await guard.readText(r, 'empty.txt', LIMIT), 'an empty file').toMatchObject({ ok: true, text: '', sha256: sha('') });
  });

  it('refuses a file over the limit, binary content, invalid UTF-8, a directory and a FIFO without waiting for a writer', async () => {
    const root = fx.root('refuse');
    fx.file(`${root}/big.txt`, 'x'.repeat(2000));
    fx.file(`${root}/at-limit.txt`, 'x'.repeat(1024));
    fx.file(`${root}/nul.dat`, 'a\u0000b');
    writeFileSync(`${root}/latin1.txt`, Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    fx.dir(`${root}/dir`);
    fx.fifo(`${root}/pipe`);
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    const reason = async (path: string): Promise<string> => {
      const read = await guard.readText(r, path, 1024);
      return read.ok ? 'ok' : read.reason;
    };
    expect(await reason('big.txt'), 'over the limit').toBe('too_large');
    expect(await reason('at-limit.txt'), 'at the limit').toBe('ok');
    expect(await reason('nul.dat'), 'a NUL byte').toBe('binary');
    expect(await reason('latin1.txt'), 'bytes that are not UTF-8').toBe('binary');
    expect(await reason('dir'), 'a directory').toBe('not_regular');
    expect(await reason('pipe'), 'a FIFO').toBe('not_regular');
  });

  it('refuses a file that grew past the limit after its size was taken', async () => {
    const root = fx.root('grow');
    fx.file(`${root}/a.txt`, 'x'.repeat(10));
    const guard = new NodePathGuard({ beforeSecondResolve: () => writeFileSync(`${root}/a.txt`, 'y'.repeat(5000)) });
    expect(await guard.readText(await rootOf(root), 'a.txt', 1024), 'the descriptor holds more than the limit').toEqual({ ok: false, reason: 'too_large' });
  });

  it('refuses to open a file that was swapped for a link to the outside between the check and the open, with the open itself refusing the link', async () => {
    const root = fx.root('swap-link');
    const outside = fx.root('outside');
    fx.file(`${outside}/secret.md`, 'secret');
    fx.file(`${root}/a.md`, 'mine');
    const hooks: GuardHooks = {
      beforeOpen: (real) => {
        rmSync(real);
        symlinkSync(`${outside}/secret.md`, real);
      },
    };
    expect(await new NodePathGuard(hooks).readText(await rootOf(root), 'a.md', LIMIT), 'the open stops at the link, which is not a path of the mount any more').toEqual({ ok: false, reason: 'changed' });
  });

  it('never opens the target of a link that took the place of the file between the check and the open, so a FIFO behind it is not opened', async () => {
    const root = fx.root('swap-link-fifo');
    const outside = fx.root('outside');
    fx.fifo(`${outside}/pipe`);
    fx.file(`${root}/a.md`, 'mine');
    const hooks: GuardHooks = {
      beforeOpen: (real) => {
        rmSync(real);
        symlinkSync(`${outside}/pipe`, real);
      },
    };
    expect(await new NodePathGuard(hooks).readText(await rootOf(root), 'a.md', LIMIT), 'the open refuses the link itself, before the type of its target is known').toEqual({ ok: false, reason: 'changed' });
  });

  it('refuses a parent directory swapped for a link to the outside between the check and the open, and the content is never returned', async () => {
    const root = fx.root('swap-parent');
    const outside = fx.root('outside');
    fx.file(`${outside}/a.md`, 'outside text');
    fx.file(`${root}/sub/a.md`, 'inside text');
    const hooks: GuardHooks = {
      beforeOpen: () => {
        renameSync(`${root}/sub`, `${root}/sub-away`);
        symlinkSync(outside, `${root}/sub`);
      },
    };
    const read = await new NodePathGuard(hooks).readText(await rootOf(root), 'sub/a.md', LIMIT);
    expect(read, 'the open followed the swapped parent to another file than the one the path named before').toEqual({ ok: false, reason: 'changed' });
  });

  describe('a parent swapped for a link to the outside and back, between two calls of the checked read', () => {
    async function readWith(plan: Plan): Promise<unknown> {
      const root = fx.root('race-read');
      const outside = fx.root('outside');
      fx.file(`${outside}/a.md`, 'outside text');
      fx.file(`${root}/sub/a.md`, 'inside text');
      return new NodePathGuard(attack(root, outside, plan)).readText(await rootOf(root), 'sub/a.md', LIMIT, { agent: true });
    }

    it('still reads the outside file when the swap lands between every pair of calls: Node cannot ask a descriptor for its path, so the race is narrowed, not closed', async () => {
      expect(await readWith(READ_THROUGH), 'the residual race of section 7').toMatchObject({ ok: true, text: 'outside text' });
    });

    it('refuses a descriptor that is not the file the path named just before the open', async () => {
      expect(await readWith({ ...READ_THROUGH, 'read:resolved': ['stay'], beforeOpen: ['out'] }), 'the lstat before the open saw the inside file').toEqual({ ok: false, reason: 'changed' });
    });

    it('refuses when the path names another file than the descriptor after the second resolve', async () => {
      expect(await readWith({ ...READ_THROUGH, 'read:resolved-again': ['stay', 'out'] }), 'the identity lstat saw the inside file').toEqual({ ok: false, reason: 'changed' });
    });

    it('resolves the path once more after the identity check, which a link standing for that check fails', async () => {
      expect(await readWith({ ...READ_THROUGH, 'read:identity-checked': ['stay', 'in'] }), 'the link still stood after the lstat').toEqual({ ok: false, reason: 'changed' });
    });

    it('compares the path with the descriptor again after the read', async () => {
      expect(await readWith({ ...READ_THROUGH, 'read:resolved-again': ['out', 'stay'] }), 'the check after the read saw the inside file').toEqual({ ok: false, reason: 'changed' });
    });

    it('answers changed, and throws nothing, for a file removed between the second resolve and the identity check', async () => {
      const root = fx.root('race-gone');
      fx.file(`${root}/a.md`, 'text');
      const guard = new NodePathGuard({ between: (step, real) => (step === 'read:resolved-again' ? rmSync(real, { force: true }) : undefined) });
      expect(await guard.readText(await rootOf(root), 'a.md', LIMIT), 'the file is gone').toEqual({ ok: false, reason: 'changed' });
    });

    it('answers changed for a file removed between the resolve and the lstat before the open', async () => {
      const root = fx.root('race-gone-early');
      fx.file(`${root}/a.md`, 'text');
      const guard = new NodePathGuard({ between: (step, real) => (step === 'read:resolved' ? rmSync(real, { force: true }) : undefined) });
      expect(await guard.readText(await rootOf(root), 'a.md', LIMIT), 'the file is gone').toEqual({ ok: false, reason: 'changed' });
    });
  });

  it('refuses a parent swapped to the outside and swapped back before the second resolve, by the device and inode of the descriptor', async () => {
    const root = fx.root('swap-back');
    const outside = fx.root('outside');
    fx.file(`${outside}/a.md`, 'outside text');
    fx.file(`${root}/sub/a.md`, 'inside text');
    const hooks: GuardHooks = {
      beforeOpen: () => {
        renameSync(`${root}/sub`, `${root}/sub-away`);
        symlinkSync(outside, `${root}/sub`);
      },
      beforeSecondResolve: () => {
        rmSync(`${root}/sub`);
        renameSync(`${root}/sub-away`, `${root}/sub`);
      },
    };
    const read = await new NodePathGuard(hooks).readText(await rootOf(root), 'sub/a.md', LIMIT);
    expect(read, 'the path looks right again, the descriptor is another file').toEqual({ ok: false, reason: 'changed' });
  });

  it('refuses a file replaced by another regular file between the check and the open when the original is back before the second resolve', async () => {
    const root = fx.root('swap-file');
    fx.file(`${root}/a.md`, 'original');
    fx.file(`${root}/other.md`, 'other');
    const hooks: GuardHooks = {
      beforeOpen: (real) => {
        renameSync(real, `${real}.away`);
        renameSync(`${root}/other.md`, real);
      },
      beforeSecondResolve: (real) => {
        renameSync(real, `${root}/other.md`);
        renameSync(`${real}.away`, real);
      },
    };
    expect(await new NodePathGuard(hooks).readText(await rootOf(root), 'a.md', LIMIT), 'same path, other file').toEqual({ ok: false, reason: 'changed' });
  });

  it('refuses a file that became a FIFO after the check without blocking on the open', async () => {
    const root = fx.root('swap-fifo');
    fx.file(`${root}/a.md`, 'file');
    const hooks: GuardHooks = {
      beforeOpen: (real) => {
        rmSync(real);
        fx.fifo(real);
      },
    };
    expect(await new NodePathGuard(hooks).readText(await rootOf(root), 'a.md', LIMIT), 'the FIFO is no regular file').toEqual({ ok: false, reason: 'not_regular' });
  });

  it('refuses a file with a second hard link to an agent and reads it for the user', async () => {
    const root = fx.root('hard');
    fx.file(`${root}/a.md`, 'shared');
    fx.hardLink(`${root}/b.md`, `${root}/a.md`);
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    expect(await guard.readText(r, 'a.md', LIMIT, { agent: true }), 'an agent').toEqual({ ok: false, reason: 'hard_link' });
    expect((await guard.readText(r, 'a.md', LIMIT)).ok, 'the user').toBe(true);
  });
});

describe('NodePathGuard.writeText', () => {
  it('replaces the file by a new one with the old mode, and leaves no temporary file', async () => {
    const root = fx.root('write');
    fx.file(`${root}/a.md`, 'old');
    chmodSync(`${root}/a.md`, 0o640);
    const guard = new NodePathGuard();
    const written = await guard.writeText(await rootOf(root), 'a.md', 'new text', sha('old'), LIMIT);
    expect(written, 'the hash of the text').toEqual({ ok: true, sha256: sha('new text') });
    expect(readFileSync(`${root}/a.md`, 'utf8'), 'the new text').toBe('new text');
    expect(lstatSync(`${root}/a.md`).mode & 0o777, 'the old mode').toBe(0o640);
    const listed = await guard.list(await rootOf(root, true), '');
    expect(listed.ok && listed.entries.map((entry) => entry.name), 'no temporary file is left').toEqual(['a.md']);
  });

  it('writes through no link: a link to a file outside is refused, and a link that is replaced was never followed', async () => {
    const root = fx.root('link-write');
    const outside = fx.root('outside');
    fx.file(`${outside}/x.md`, 'outside');
    fx.link(`${root}/out.md`, `${outside}/x.md`);
    fx.file(`${root}/real.md`, 'real');
    fx.link(`${root}/in.md`, 'real.md');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    expect(await guard.writeText(r, 'out.md', 'x', sha('outside'), LIMIT), 'a link to the outside').toEqual({ ok: false, reason: 'leaves_mount' });
    expect(readFileSync(`${outside}/x.md`, 'utf8'), 'the outside file is untouched').toBe('outside');
    expect(await guard.writeText(r, 'in.md', 'via link', sha('real'), LIMIT), 'a link inside writes the target').toMatchObject({ ok: true });
    expect(readFileSync(`${root}/real.md`, 'utf8'), 'the target has the text').toBe('via link');
    expect(lstatSync(`${root}/in.md`).isSymbolicLink(), 'the link stays a link').toBe(true);
  });

  it('replaces a file with a second hard link by a new file and leaves the other name with the old file', async () => {
    const root = fx.root('hard-write');
    fx.file(`${root}/a.md`, 'shared');
    fx.hardLink(`${root}/b.md`, `${root}/a.md`);
    expect(await new NodePathGuard().writeText(await rootOf(root), 'a.md', 'changed', sha('shared'), LIMIT), 'the write').toMatchObject({ ok: true });
    expect(readFileSync(`${root}/a.md`, 'utf8'), 'the written name').toBe('changed');
    expect(readFileSync(`${root}/b.md`, 'utf8'), 'the other name').toBe('shared');
  });

  it('answers a conflict for a stale hash, for null where a file exists and for a file created meanwhile, and keeps what is on disk', async () => {
    const root = fx.root('conflict');
    fx.file(`${root}/a.md`, 'v1');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    expect(await guard.writeText(r, 'a.md', 'x', sha('other'), LIMIT), 'a stale hash').toEqual({ ok: false, reason: 'conflict' });
    expect(await guard.writeText(r, 'a.md', 'x', null, LIMIT), 'null where a file exists').toEqual({ ok: false, reason: 'conflict' });
    expect(await guard.writeText(r, '', 'x', null, LIMIT), 'null for the root').toEqual({ ok: false, reason: 'conflict' });
    const racing = new NodePathGuard({ afterTemporaryFile: () => writeFileSync(`${root}/new.md`, 'someone was faster') });
    expect(await racing.writeText(r, 'new.md', 'mine', null, LIMIT), 'a file that appeared while the temporary file was written').toEqual({ ok: false, reason: 'conflict' });
    expect(readFileSync(`${root}/new.md`, 'utf8'), 'their file stays').toBe('someone was faster');
    const edited = new NodePathGuard({ afterTemporaryFile: () => writeFileSync(`${root}/a.md`, 'v2 by someone else') });
    expect(await edited.writeText(r, 'a.md', 'mine', sha('v1'), LIMIT), 'a file that changed after its hash was checked').toEqual({ ok: false, reason: 'conflict' });
    expect(readFileSync(`${root}/a.md`, 'utf8'), 'their text stays').toBe('v2 by someone else');
    const listed = await guard.list(await rootOf(root, true), '');
    expect(listed.ok && listed.entries.map((entry) => entry.name).sort(), 'every temporary file was removed').toEqual(['a.md', 'new.md']);
  });

  it('creates a new file with null, refuses where its directory is missing, a link stands, or the name is hidden', async () => {
    const root = fx.root('create');
    fx.dir(`${root}/docs`);
    fx.link(`${root}/dangling.md`, 'nothing');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    expect(await guard.writeText(r, 'docs/new.md', 'fresh', null, LIMIT), 'a new file').toEqual({ ok: true, sha256: sha('fresh') });
    expect(readFileSync(`${root}/docs/new.md`, 'utf8'), 'its text').toBe('fresh');
    expect(await guard.writeText(r, 'nodir/new.md', 'x', null, LIMIT), 'a directory that is not there').toEqual({ ok: false, reason: 'missing' });
    expect(await guard.writeText(r, 'dangling.md', 'x', null, LIMIT), 'a dangling link is not replaced').toEqual({ ok: false, reason: 'missing' });
    expect(await guard.writeText(r, '.new', 'x', null, LIMIT), 'a hidden name').toEqual({ ok: false, reason: 'hidden' });
    expect(await guard.writeText(r, 'docs/new.md/inside', 'x', null, LIMIT), 'a file used as a directory').toMatchObject({ ok: false });
    expect(await guard.writeText(r, 'missing.md', 'x', sha('x'), LIMIT), 'a hash for a file that is not there').toEqual({ ok: false, reason: 'missing' });
    expect(await guard.writeText(await rootOf(root, true), '.new', 'ok', null, LIMIT), 'a hidden name when hidden files are shown').toMatchObject({ ok: true });
  });

  it('refuses text with a NUL byte, text that is not well formed and text over the limit before it touches the disk', async () => {
    const root = fx.root('text');
    fx.file(`${root}/a.md`, 'a');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    expect(await guard.writeText(r, 'a.md', 'a\u0000', sha('a'), LIMIT), 'a NUL byte').toEqual({ ok: false, reason: 'binary' });
    expect(await guard.writeText(r, 'a.md', 'a\ud800', sha('a'), LIMIT), 'a lone surrogate').toEqual({ ok: false, reason: 'binary' });
    expect(await guard.writeText(r, 'a.md', 'x'.repeat(2000), sha('a'), 1024), 'over the limit').toEqual({ ok: false, reason: 'too_large' });
    expect(await guard.writeText(r, '../a.md', 'x', null, LIMIT), 'above the root').toEqual({ ok: false, reason: 'escapes' });
    expect(readFileSync(`${root}/a.md`, 'utf8'), 'the file is untouched').toBe('a');
  });

  it('refuses a directory it cannot write into as read-only', async () => {
    if (process.getuid?.() === 0) return;
    const root = fx.root('readonly');
    fx.file(`${root}/a.md`, 'a');
    chmodSync(root, 0o500);
    try {
      expect(await new NodePathGuard().writeText(await rootOf(root), 'a.md', 'b', sha('a'), LIMIT), 'no right to create the temporary file').toEqual({ ok: false, reason: 'read_only' });
    } finally {
      chmodSync(root, 0o700);
    }
  });

  it('refuses a write when the directory was swapped for a link before the temporary file was checked, and removes the temporary file', async () => {
    const root = fx.root('swap-before');
    const outside = fx.root('outside');
    fx.file(`${outside}/a.md`, 'outside original');
    fx.file(`${root}/sub/a.md`, 'inside');
    const hooks: GuardHooks = {
      afterTemporaryFile: (temporary) => {
        // The same file under the same name in the outside directory, so only the directory check can tell.
        linkSync(temporary, `${outside}/${temporary.slice(temporary.lastIndexOf('/') + 1)}`);
        renameSync(`${root}/sub`, `${root}/sub-away`);
        symlinkSync(outside, `${root}/sub`);
      },
    };
    const written = await new NodePathGuard(hooks).writeText(await rootOf(root), 'sub/a.md', 'new', sha('inside'), LIMIT);
    expect(written, 'the directory no longer resolves to itself').toEqual({ ok: false, reason: 'changed' });
    expect(readFileSync(`${outside}/a.md`, 'utf8'), 'the outside file is untouched').toBe('outside original');
  });

  it('reports a write that landed outside through a directory swapped for a link right before the rename, naming both paths', async () => {
    const root = fx.root('swap-rename');
    const outside = fx.root('outside');
    fx.file(`${outside}/a.md`, 'outside original');
    fx.file(`${root}/sub/a.md`, 'inside');
    const hooks: GuardHooks = {
      beforeRename: (temporary) => {
        const name = temporary.slice(temporary.lastIndexOf('/') + 1);
        writeFileSync(`${outside}/${name}`, 'planted');
        renameSync(`${root}/sub`, `${root}/sub-away`);
        symlinkSync(outside, `${root}/sub`);
      },
    };
    const outcome = await new NodePathGuard(hooks).writeText(await rootOf(root), 'sub/a.md', 'new', sha('inside'), LIMIT).catch((error: unknown) => error);
    expect(outcome, 'an error, since the damage cannot be undone').toBeInstanceOf(GuardRaceError);
    const race = outcome as GuardRaceError;
    expect(race.checked, 'the path that was checked').toBe(`${root}/sub/a.md`);
    expect(race.actual, 'where the file landed').toBe(`${outside}/a.md`);
    expect(race.message, 'both paths in the message').toContain(race.actual);
  });

  it('creates the temporary file exclusively and never through a link, so a link planted at its name stops the write', async () => {
    const root = fx.root('planted');
    const outside = fx.root('outside');
    fx.file(`${outside}/target.md`, 'outside original');
    fx.file(`${root}/a.md`, 'a');
    fx.link(`${root}/.plan.tmp`, `${outside}/target.md`);
    const guard = new NodePathGuard({ temporaryName: () => '.plan.tmp' });
    const outcome = await guard.writeText(await rootOf(root), 'a.md', 'new', sha('a'), LIMIT).catch((error: unknown) => error);
    expect(outcome, 'the open failed because the name exists').toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(`${outside}/target.md`, 'utf8'), 'the file behind the link is untouched').toBe('outside original');
    expect(readFileSync(`${root}/a.md`, 'utf8'), 'the file is untouched').toBe('a');
  });

  it('refuses a write whose checked read of the file meets a parent swapped between two calls, and leaves the outside file alone', async () => {
    const root = fx.root('race-write');
    const outside = fx.root('outside');
    fx.file(`${outside}/a.md`, 'same');
    fx.file(`${root}/sub/a.md`, 'same');
    const hooks = attack(root, outside, { ...READ_THROUGH, 'read:resolved-again': ['stay', 'out'] });
    expect(await new NodePathGuard(hooks).writeText(await rootOf(root), 'sub/a.md', 'new', sha('same'), LIMIT), 'the read before the write refuses').toEqual({ ok: false, reason: 'changed' });
    expect(readFileSync(`${outside}/a.md`, 'utf8'), 'the outside file is untouched').toBe('same');
    expect(readFileSync(`${root}/sub/a.md`, 'utf8'), 'the inside file is untouched').toBe('same');
  });

  it('holds the file that was hashed against the one it replaces, by the descriptor it was read from, so a save in between is a conflict', async () => {
    const root = fx.root('lost-update');
    fx.file(`${root}/a.md`, 'v1');
    let runs = 0;
    const hooks: GuardHooks = {
      between: (step, real) => {
        if (step !== 'read:identity-checked') return;
        runs += 1;
        // After the last comparison of the read: another program saves the file as editors do, by a rename.
        if (runs === 2) {
          writeFileSync(`${real}.other`, 'v2 by someone else');
          renameSync(`${real}.other`, real);
        }
      },
    };
    expect(await new NodePathGuard(hooks).writeText(await rootOf(root), 'a.md', 'mine', sha('v1'), LIMIT), 'the file is not the one that was hashed').toEqual({ ok: false, reason: 'conflict' });
    expect(readFileSync(`${root}/a.md`, 'utf8'), 'their text stays').toBe('v2 by someone else');
  });

  it('answers changed, and throws nothing, for the file of a write removed while its hash is checked', async () => {
    const root = fx.root('write-gone');
    fx.file(`${root}/a.md`, 'v1');
    const guard = new NodePathGuard({ between: (step, real) => (step === 'read:resolved-again' ? rmSync(real, { force: true }) : undefined) });
    expect(await guard.writeText(await rootOf(root), 'a.md', 'mine', sha('v1'), LIMIT), 'the file is gone').toEqual({ ok: false, reason: 'changed' });
  });

  it('removes the temporary file and reports the failure when the rename cannot happen', async () => {
    const root = fx.root('rename-fails');
    fx.file(`${root}/a.md`, 'a');
    const hooks: GuardHooks = { beforeRename: (temporary) => rmSync(temporary) };
    expect(await new NodePathGuard(hooks).writeText(await rootOf(root), 'a.md', 'b', sha('a'), LIMIT), 'the temporary file is gone').toEqual({ ok: false, reason: 'changed' });
    expect(readFileSync(`${root}/a.md`, 'utf8'), 'the file is untouched').toBe('a');
  });
});

describe('NodePathGuard.list', () => {
  it('describes files, directories, links and other entries without sorting or hiding anything', async () => {
    const root = fx.root('list');
    const outside = fx.root('outside');
    fx.file(`${root}/b.md`, 'bb');
    fx.file(`${root}/t.txt`, 't');
    fx.file(`${root}/c.png`, 'p');
    fx.dir(`${root}/d`);
    fx.file(`${root}/.env`, 'x');
    fx.fifo(`${root}/pipe`);
    fx.file(`${root}/real.md`, 'r');
    fx.link(`${root}/in.md`, 'real.md');
    fx.link(`${root}/.env-link`, 'real.md');
    fx.link(`${root}/hidden-target.md`, '.env');
    fx.link(`${root}/out.md`, `${outside}/x`);
    fx.file(`${outside}/y`, 'y');
    fx.link(`${root}/out2.md`, `${outside}/y`);
    fx.link(`${root}/dangling.md`, 'nothing');
    const listed = await new NodePathGuard().list(await rootOf(root), '');
    if (!listed.ok) throw new Error('no listing');
    const byName = new Map(listed.entries.map((entry) => [entry.name, entry]));
    expect(byName.get('b.md'), 'a Markdown file').toMatchObject({ type: 'file', path: 'b.md', size: 2, hidden: false, opensAs: 'markdown' });
    expect(byName.get('t.txt')?.opensAs, 'a text file').toBe('text');
    expect(byName.get('c.png')?.opensAs, 'another file').toBe('other');
    expect(byName.get('d'), 'a directory').toMatchObject({ type: 'directory', path: 'd', hidden: false });
    expect(byName.get('.env')?.hidden, 'a dot name').toBe(true);
    expect(byName.get('pipe'), 'a FIFO').toMatchObject({ type: 'other' });
    expect(byName.get('in.md'), 'a link inside').toMatchObject({ type: 'link', link: 'inside', hidden: false });
    expect(byName.get('hidden-target.md'), 'a visible link to a hidden file is hidden').toMatchObject({ type: 'link', link: 'inside', hidden: true });
    expect(byName.get('.env-link')?.hidden, 'a hidden link').toBe(true);
    expect(byName.get('out2.md'), 'a link outside').toMatchObject({ type: 'link', link: 'outside' });
    expect(byName.get('out.md'), 'a dangling link outside').toMatchObject({ type: 'link', link: 'dangling' });
    expect(byName.get('dangling.md'), 'a dangling link').toMatchObject({ type: 'link', link: 'dangling' });
  });

  it('gives the paths of a subdirectory from the root and refuses what the guard refuses', async () => {
    const root = fx.root('sub');
    fx.file(`${root}/docs/a.md`, 'a');
    fx.file(`${root}/a.md`, 'a');
    const guard = new NodePathGuard();
    const r = await rootOf(root);
    const listed = await guard.list(r, 'docs/');
    expect(listed.ok && listed.entries.map((entry) => entry.path), 'paths from the root').toEqual(['docs/a.md']);
    expect(await guard.list(r, 'a.md'), 'a file is no directory').toEqual({ ok: false, reason: 'not_regular' });
    expect(await guard.list(r, '..'), 'above the root').toEqual({ ok: false, reason: 'escapes' });
    expect(await guard.list(r, 'nope'), 'missing').toEqual({ ok: false, reason: 'missing' });
  });

  it('discards a listing of a directory that was swapped for a link to the outside while it was read', async () => {
    const root = fx.root('swap-list');
    const outside = fx.root('outside');
    fx.file(`${outside}/secret-name.md`, 'x');
    fx.file(`${root}/sub/a.md`, 'a');
    const hooks: GuardHooks = {
      beforeListChecked: () => {
        renameSync(`${root}/sub`, `${root}/sub-away`);
        symlinkSync(outside, `${root}/sub`);
      },
    };
    expect(await new NodePathGuard(hooks).list(await rootOf(root), 'sub'), 'no names of the outside directory are shown').toEqual({ ok: false, reason: 'changed' });
  });

  describe('a parent swapped for a link to the outside and back, between two calls of the listing', () => {
    async function listWith(plan: Plan): Promise<unknown> {
      const root = fx.root('race-list');
      const outside = fx.root('outside');
      fx.file(`${outside}/inner/secret-name`, 'x');
      fx.file(`${root}/sub/inner/a.md`, 'a');
      // The swapped parent lies above the listed directory, so every lstat of the directory follows it.
      const listed = await new NodePathGuard(attack(root, outside, plan)).list(await rootOf(root), 'sub/inner');
      return listed.ok ? { ok: true, names: listed.entries.map((entry) => entry.name) } : listed;
    }

    it('still lists the outside names when the swap lands between every pair of calls: the race is narrowed, not closed', async () => {
      expect(await listWith(LIST_THROUGH), 'the residual race of section 7').toEqual({ ok: true, names: ['secret-name'] });
    });

    it('refuses when the directory differs right after the readdir from the one before it', async () => {
      expect(await listWith({ ...LIST_THROUGH, 'list:read': ['in'] }), 'the lstat after the readdir saw the inside directory').toEqual({ ok: false, reason: 'changed' });
    });

    it('refuses when the path no longer resolves to the listed directory', async () => {
      expect(await listWith({ ...LIST_THROUGH, beforeListChecked: ['stay'] }), 'the second resolve met the link').toEqual({ ok: false, reason: 'changed' });
    });

    it('refuses when the directory differs after the second resolve', async () => {
      expect(await listWith({ ...LIST_THROUGH, 'list:resolved-again': ['stay'] }), 'the last lstat saw the inside directory').toEqual({ ok: false, reason: 'changed' });
    });

    it('resolves the path once more after the last identity check', async () => {
      expect(await listWith({ ...LIST_THROUGH, 'list:identity-checked': ['stay'] }), 'the link still stood after the lstat').toEqual({ ok: false, reason: 'changed' });
    });

    it('answers changed, and throws nothing, for a directory removed between its calls', async () => {
      const root = fx.root('list-gone');
      fx.file(`${root}/sub/a.md`, 'a');
      for (const at of ['list:resolved', 'list:stat-before'] as const) {
        fx.file(`${root}/sub/a.md`, 'a');
        const guard = new NodePathGuard({ between: (step, real) => (step === at ? rmSync(real, { recursive: true, force: true }) : undefined) });
        expect(await guard.list(await rootOf(root), 'sub'), `removed at ${at}`).toEqual({ ok: false, reason: 'changed' });
      }
    });
  });

  it('gives size, time and link target only to the entries the listing shows first, and the type to the rest', async () => {
    const root = fx.root('detail');
    fx.dir(`${root}/z-dir`);
    for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) fx.file(`${root}/${name}`, name);
    fx.file(`${root}/.hidden.md`, 'h');
    fx.link(`${root}/e-link.md`, 'a.md');
    const listed = await new NodePathGuard({}, { detailedEntries: () => 3 }).list(await rootOf(root), '');
    if (!listed.ok) throw new Error('no listing');
    const byName = new Map(listed.entries.map((entry) => [entry.name, entry]));
    expect(listed.entries.map((entry) => entry.name).sort(), 'every entry is listed').toEqual(['.hidden.md', 'a.md', 'b.md', 'c.md', 'd.md', 'e-link.md', 'z-dir']);
    expect(byName.get('z-dir'), 'a directory comes first').toMatchObject({ type: 'directory' });
    expect([byName.get('a.md')?.size, byName.get('b.md')?.size], 'the first files by name have their size').toEqual([4, 4]);
    expect(byName.get('c.md'), 'a file past the limit has its type').toMatchObject({ type: 'file', opensAs: 'markdown' });
    expect([byName.get('c.md')?.size, byName.get('c.md')?.mtimeMs], 'and no size or time').toEqual([undefined, undefined]);
    expect(byName.get('e-link.md'), 'a link past the limit has no target').toEqual({ name: 'e-link.md', path: 'e-link.md', type: 'link', hidden: false });
    expect(byName.get('.hidden.md'), 'a hidden name is not detailed').toEqual({ name: '.hidden.md', path: '.hidden.md', type: 'file', hidden: true, opensAs: 'markdown' });
    const all = await new NodePathGuard().list(await rootOf(root), '');
    expect(all.ok && all.entries.every((entry) => entry.type !== 'file' || entry.size !== undefined), 'without a limit every file has its size').toBe(true);
  });

  it('discards a listing of a directory that was replaced by another one with the same name while it was read', async () => {
    const root = fx.root('replace-list');
    fx.file(`${root}/sub/a.md`, 'a');
    const hooks: GuardHooks = {
      beforeListChecked: () => {
        renameSync(`${root}/sub`, `${root}/sub-away`);
        mkdirSync(`${root}/sub`);
      },
    };
    expect(await new NodePathGuard(hooks).list(await rootOf(root), 'sub'), 'the identity differs').toEqual({ ok: false, reason: 'changed' });
  });
});

describe('NodePathGuard.identity', () => {
  it('answers kind, real path, device and inode of a directory and a file, and nothing for a missing path, a FIFO or a link that dangles', async () => {
    const root = fx.root('identity');
    fx.file(`${root}/a.md`, 'a');
    fx.fifo(`${root}/pipe`);
    fx.link(`${root}/dangling`, 'nothing');
    fx.link(`${root}/alias`, 'a.md');
    const guard = new NodePathGuard();
    const dir = await guard.identity(root);
    expect(dir, 'a directory').toMatchObject({ realPath: root, kind: 'directory' });
    expect(dir?.inode, 'the inode the file system gives').toBe(statSync(root).ino);
    expect(await guard.identity(`${root}/alias`), 'a link to a file is that file').toMatchObject({ realPath: `${root}/a.md`, kind: 'file' });
    expect(await guard.identity(`${root}/nope`), 'nothing there').toBeUndefined();
    expect(await guard.identity(`${root}/pipe`), 'a FIFO is no root').toBeUndefined();
    expect(await guard.identity(`${root}/dangling`), 'a dangling link').toBeUndefined();
  });
});
