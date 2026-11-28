import { describe, expect, it } from 'vitest';
import { isInside, refusedFileNoteTarget, refusedMountRoot, type RefusedRootsLayout } from './refusedRoots';

const layout: RefusedRootsLayout = {
  home: '/home/ann',
  protectedPaths: ['/home/ann/Library/Application Support/Agide', '/home/ann/Library/Logs/Agide', '/home/ann/.claude', '/home/ann/.ssh', '/home/ann/.aws'],
  fileNoteDirs: ['/home/ann/Library/Application Support/Agide/profiles/work/notes'],
};

describe('isInside', () => {
  it('compares whole components, not prefixes of names', () => {
    expect(isInside('/a/b', '/a/b'), 'the same path').toBe(true);
    expect(isInside('/a/b/c', '/a/b'), 'a child').toBe(true);
    expect(isInside('/a/bc', '/a/b'), 'a sibling with a longer name').toBe(false);
    expect(isInside('/a', '/a/b'), 'a parent is not inside its child').toBe(false);
    expect(isInside('/anything', '/'), 'everything is inside the root').toBe(true);
  });
});

describe('refusedMountRoot', () => {
  it('refuses the root of the disk and the home directory itself, with their reasons', () => {
    expect(refusedMountRoot('/', layout)?.reason, 'the root of the disk').toBe('filesystem_root');
    expect(refusedMountRoot('/home/ann', layout)?.reason, 'the home directory').toBe('home');
  });

  it('accepts folders and files inside the home directory and other places', () => {
    for (const path of ['/home/ann/vault', '/home/ann/Documents/notes.md', '/private/tmp/work', '/Volumes/Disk/vault', '/home/ann/Library/Application Support/Other']) {
      expect(refusedMountRoot(path, layout), path).toBeUndefined();
    }
  });

  it('refuses a protected place and everything inside it', () => {
    for (const path of [...layout.protectedPaths, '/home/ann/.ssh/id_x', '/home/ann/.claude/projects/x/y.jsonl', '/home/ann/Library/Application Support/Agide/profiles/work/notes']) {
      expect(refusedMountRoot(path, layout)?.reason, path).toBe('protected');
    }
  });

  it('refuses a root that contains a protected place, but not a sibling whose name starts the same', () => {
    expect(refusedMountRoot('/home/ann/Library', layout)?.reason, 'a parent of the app root and the logs').toBe('protected');
    expect(refusedMountRoot('/home', layout)?.reason, 'the parent of the home directory').toBe('protected');
    expect(refusedMountRoot('/home/ann/.sshkeys', layout), 'a sibling of .ssh').toBeUndefined();
    expect(refusedMountRoot('/home/ann/.claude-old', layout), 'a sibling of .claude').toBeUndefined();
  });

  it('never accepts the notes directory of a profile as a mount root, though file notes live there', () => {
    expect(refusedMountRoot('/home/ann/Library/Application Support/Agide/profiles/work/notes', layout)?.reason, 'inside the app root').toBe('protected');
  });

  it('names the kind of place and never the path', () => {
    const message = refusedMountRoot('/home/ann/.aws/credentials', layout)?.message ?? '';
    expect(message, 'the sentence says what the place holds').toContain('credentials');
    expect(message, 'the sentence names no path').not.toContain('.aws');
  });
});

describe('refusedFileNoteTarget', () => {
  it('allows the notes directory of the profile, though it lies inside the app root', () => {
    expect(refusedFileNoteTarget('/home/ann/Library/Application Support/Agide/profiles/work/notes/plan.md', layout), 'a file in the notes directory').toBeUndefined();
  });

  it('refuses other files inside protected places', () => {
    expect(refusedFileNoteTarget('/home/ann/Library/Application Support/Agide/profiles/work/settings.json', layout)?.reason, 'a file of the profile outside the notes directory').toBe('protected');
    expect(refusedFileNoteTarget('/home/ann/.ssh/config', layout)?.reason, 'a credential file').toBe('protected');
    expect(refusedFileNoteTarget('/home/ann/Library/Application Support/Agide/profiles/work/notes-old/a.md', layout)?.reason, 'a directory whose name starts like the notes directory').toBe('protected');
  });

  it('allows files elsewhere, also the home directory\'s own files, since a file cannot contain a protected place', () => {
    expect(refusedFileNoteTarget('/home/ann/Documents/plan.md', layout), 'a document').toBeUndefined();
    expect(refusedFileNoteTarget('/home/ann/plan.md', layout), 'a file in the home directory').toBeUndefined();
  });
});
