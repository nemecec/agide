import { join, sep } from 'node:path';
import { contains } from './hostLaunch';
import { folded, type ResolvedPath } from './launchDirectories';

/**
 * The places below a directory of an agent that the agent does not write all the same: `srt` keeps the files that git,
 * an editor, a shell or the CLI of the user run out of its reach, and the directories of the review below the task base
 * belong to the checks and the reviewers. A link that leads into one of them would open it to the next launch.
 */

/**
 * What `srt` denies to write in and below the working directory of a launch, and in no other directory that its settings
 * open: `DANGEROUS_FILES` and `getDangerousDirectories` in `dist/sandbox/sandbox-utils.js` of
 * `@anthropic-ai/sandbox-runtime` 0.0.83, and the hooks and the configuration of git that `macGetMandatoryDenyEntries`
 * and `linuxGetMandatoryDenyPaths` add to them.
 */
export const SRT_PROTECTED: readonly string[] = [
  '.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.mcp.json',
  '.vscode', '.idea', '.claude/commands', '.claude/agents', '.git/hooks', '.git/config',
];

/** The names in which these places start. `.git` and `.claude` count as a whole, since a link to one of them opens what lies in it. */
const PROTECTED_NAMES: ReadonlySet<string> = new Set(SRT_PROTECTED.map((place) => folded(place.split('/')[0] ?? place)));

/** The directories of the review below the task base (`src/main/modules/review.ts`): the checkouts and the clones of the checks, and the checkouts of the reviewers. */
export const REVIEW_DIRECTORIES: readonly string[] = ['review-checks', 'review-check-caches', 'review-runs'];

/** Whether `path`, a place in the directory `row` of an agent, is protected from an agent that writes `row`. Both are real paths. */
export type Shield = (row: string, path: string) => boolean;

/** The shield of a profile whose agents get their workspaces below `agentRoots`, which are read at most once. Names in any letter case count. */
export function shieldOf(agentRoots: () => readonly ResolvedPath[]): Shield {
  let review: readonly string[] | undefined;
  return (row, path) => {
    if (path.slice(row.length).split(sep).some((name) => PROTECTED_NAMES.has(folded(name)))) return true;
    review ??= agentRoots().flatMap(({ real }) => real.flatMap((root) => REVIEW_DIRECTORIES.map((name) => folded(join(root, name)))));
    const [at, above] = [folded(path), folded(row)];
    return review.some((directory) => contains(directory, at) && !contains(directory, above));
  };
}
