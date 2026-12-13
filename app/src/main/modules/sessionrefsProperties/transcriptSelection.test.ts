import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { selectTranscript } from '../../../core/sessionrefs/selectTranscript';
import { inspectTranscript } from '../../../core/sessionrefs/tailerFiles';
import { transcriptCandidate } from '../sessionrefs';
import { scratch } from './support';

const hints = ['absent', 'malformed', 'trailing separator', 'missing', 'regular', 'link', 'hard link', 'other session', 'directory', 'other owner', 'outside'] as const;
const fallbacks = ['missing', 'regular', 'refused', 'hard link'] as const;

for (const hint of hints) {
  it.each(fallbacks)('selects a transcript for a ' + hint + ' hint and a %s fallback', fallbackKind => {
    const root = scratch();
    const project = join(root, 'projects', 'reported');
    const cwdProject = join(root, 'projects', 'cwd');
    mkdirSync(project, { recursive: true });
    mkdirSync(cwdProject);
    const file = join(project, 'one.jsonl');
    const fallback = join(cwdProject, 'one.jsonl');
    let reported: string | undefined = file;
    switch (hint) {
      case 'absent': reported = undefined; break;
      case 'malformed': reported = 'projects/reported/one.jsonl'; break;
      case 'trailing separator': reported = file + '/'; writeFileSync(file, ''); break;
      case 'other session': reported = join(project, 'other.jsonl'); writeFileSync(reported, ''); break;
      case 'outside': {
        const outside = join(scratch(), 'projects', 'reported');
        mkdirSync(outside, { recursive: true });
        reported = join(outside, 'one.jsonl');
        writeFileSync(reported, '');
        break;
      }
      case 'link': symlinkSync(fallback, file); break;
      case 'hard link': writeFileSync(file, ''); linkSync(file, file + '.copy'); break;
      case 'directory': mkdirSync(file); break;
      case 'other owner': case 'regular': writeFileSync(file, ''); break;
      case 'missing': break;
    }
    if (fallbackKind === 'regular') writeFileSync(fallback, '');
    if (fallbackKind === 'refused') mkdirSync(fallback);
    if (fallbackKind === 'hard link') {
      writeFileSync(fallback, '');
      linkSync(fallback, fallback + '.copy');
    }

    const probe = (path: string) => {
      const owner = path === file && hint === 'other owner'
        ? vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1) : undefined;
      try { return inspectTranscript(path, root); } finally { owner?.mockRestore(); }
    };
    const candidate = reported && transcriptCandidate(root, reported, 'one');
    const choice = selectTranscript(candidate, fallback, probe);
    expect(choice.hint).toBe(hint === 'regular' || hint === 'missing' ? file : undefined);
    expect(choice.selected?.file).toBe(hint === 'regular' ? file : fallbackKind === 'regular' ? fallback : undefined);
  });
}

it('refuses a transcript when a link replaces its retained root', () => {
  const parent = scratch();
  const root = join(parent, 'config');
  const moved = join(parent, 'moved');
  const suffix = join('projects', 'reported', 'one.jsonl');
  mkdirSync(join(moved, 'projects', 'reported'), { recursive: true });
  writeFileSync(join(moved, suffix), '');
  symlinkSync(moved, root);
  expect(inspectTranscript(join(root, suffix), root)).toBe('refused');
});

it('keeps a missing candidate when the retained root has a linked parent spelling', () => {
  const parent = scratch();
  const actual = join(parent, 'actual');
  const alias = join(parent, 'alias');
  mkdirSync(actual);
  symlinkSync(actual, alias);
  const root = join(actual, 'config');
  const suffix = join('projects', 'reported', 'one.jsonl');
  const candidate = transcriptCandidate(root, join(alias, 'config', suffix), 'one');
  expect(selectTranscript(candidate, undefined, file => inspectTranscript(file, root))).toEqual({
    hint: join(root, suffix), selected: undefined,
  });
});
