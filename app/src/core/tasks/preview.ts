import { composePrompt } from './promptText';
import { parseTaskSource, sourceTitle } from './parseSource';
import { slugOf } from './remotes';
import type { TaskSourceKind, PullRequestInfo } from './types';

export interface TaskPreview {
  readonly kind: TaskSourceKind;
  readonly fork?: string;
  readonly refusal?: string;
  /** The commands the start runs, with placeholders for what is only known when it runs. */
  readonly commands: readonly string[];
  /** The first prompt, without the text of the pull request or ticket (that stays in the source file). */
  readonly prompt: string;
  /** The local repository found for a pull request. */
  readonly repoPath?: string;
}

export interface PreviewInput {
  readonly source: string;
  readonly instruction?: string;
  readonly repoPath?: string;
  readonly base?: string;
  readonly remote?: string;
  readonly worktreeDir: string;
  readonly pullRequest?: PullRequestInfo;
  readonly isCrossRepository?: boolean;
  readonly baseRefName?: string;
}

/** What a start would run and type, computed without running anything. Pure. */
export function previewTaskStart(input: PreviewInput): TaskPreview {
  const source = parseTaskSource(input.source);
  const remote = input.remote ?? 'origin';
  const repo = input.repoPath;
  const commands: string[] = [];
  if (source.kind === 'pull-request') {
    commands.push(`gh pr view ${source.number} --repo=${source.owner}/${source.repo} --json number,title,url,state,author,headRefName,baseRefName,isCrossRepository,headRepositoryOwner,body,files`);
    if (repo !== undefined) {
      commands.push(
        `git -C ${repo} fetch --quiet --no-write-fetch-head --no-tags --refmap= -- ${remote} +refs/pull/${source.number}/head:refs/agide/start/<folder id>`,
        `git -C ${repo} branch -- agide/pr-${source.number} <commit id>`,
        `git -C ${repo} update-ref -d -- refs/agide/start/<folder id>`,
        `git -C ${repo} worktree add --quiet -- ${input.worktreeDir} agide/pr-${source.number}`,
      );
    }
  } else if (repo !== undefined) {
    const base = input.base ?? 'origin/HEAD';
    const branch = `agide/${slugOf(sourceTitle(source)) || 'task'}-<folder id>`;
    commands.push(
      `git -C ${repo} fetch --quiet --no-write-fetch-head -- ${remote}`,
      `git -C ${repo} branch -- ${branch} <commit id of ${base}>`,
      `git -C ${repo} worktree add --quiet -- ${input.worktreeDir} ${branch}`,
    );
  }
  const refusal = source.kind === 'pull-request' && repo === undefined ? `no local repository with a remote for ${source.owner}/${source.repo}; choose its path` : undefined;
  const prompt = refusal === undefined ? composePrompt({
    source,
    author: { kind: 'user' },
    crossRepository: input.isCrossRepository ?? input.pullRequest?.isCrossRepository ?? false,
    ...(input.instruction === undefined ? {} : { instruction: input.instruction }),
    workdir:
      repo === undefined
        ? {}
        : {
            repository: source.kind === 'pull-request' ? `${source.owner}/${source.repo}` : repo.replace(/\/+$/, '').split('/').pop() ?? '',
            branch: source.kind === 'pull-request' ? `agide/pr-${source.number}` : 'agide/<slug>',
            commit: '<commit id>',
            base: input.base ?? (source.kind === 'pull-request' ? input.baseRefName ?? input.pullRequest?.baseRefName ?? '<base branch>' : 'origin/HEAD'),
          },
    ...(repo === undefined ? {} : { claudeMd: '<CLAUDE.md of the repository at the base commit>' }),
    ...(source.kind === 'pull-request' ? { sourceFile: '<source directory>/task-source.md' } : {}),
  }) : '';
  return { ...(refusal === undefined ? {} : { refusal }), kind: source.kind, commands, prompt, ...(input.pullRequest?.isCrossRepository ? { fork: input.pullRequest.headRepositoryOwner ?? 'an unavailable owner' } : {}), ...(repo === undefined ? {} : { repoPath: repo }) };
}
