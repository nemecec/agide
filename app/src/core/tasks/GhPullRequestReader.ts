import { z } from 'zod';
import { ExecError, execFileNoShell, type Exec } from './exec';
import { TaskStartError, type PullRequestInfo, type PullRequestReader, type TaskSource } from './types';

export const GH_TIMEOUT_MS = 20_000;
const FIELDS = 'number,title,url,state,author,headRefName,baseRefName,isCrossRepository,headRepositoryOwner,body,files';

const ghPullRequest = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  author: z.object({ login: z.string() }).nullable().optional(),
  headRefName: z.string(),
  baseRefName: z.string(),
  isCrossRepository: z.boolean(),
  headRepositoryOwner: z.object({ login: z.string() }).nullable().optional(),
  body: z.string().nullable().optional(),
  files: z.array(z.object({ path: z.string() })).optional(),
});

/** The state needed for cleanup, without text from the pull request author (0054 section 3.8). */
export interface PullRequestState {
  readonly state: string;
  readonly mergedAt?: string;
  readonly headRefOid: string;
}

const ghPullRequestState = z.object({
  state: z.string(),
  mergedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/),
});

/**
 * Reads a pull request with `gh pr view` (0028 section 9). Owner, repository and number come from the parsed
 * source and are passed as separate arguments; the raw input never reaches `gh`.
 */
export class GhPullRequestReader implements PullRequestReader {
  constructor(
    private readonly options: { readonly env: () => NodeJS.ProcessEnv; readonly exec?: Exec; readonly executable?: string },
  ) {}

  async read(source: Extract<TaskSource, { kind: 'pull-request' }>): Promise<PullRequestInfo> {
    const stdout = await this.run(['pr', 'view', String(source.number), `--repo=${source.owner}/${source.repo}`, '--json', FIELDS]);
    const parsed = ghPullRequest.safeParse(safeJson(stdout));
    if (!parsed.success) throw new TaskStartError('gh_failed', 'gh returned a pull request in a form Agide does not read');
    const pr = parsed.data;
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      state: pr.state,
      author: pr.author?.login ?? 'unknown',
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      isCrossRepository: pr.isCrossRepository,
      ...(pr.headRepositoryOwner == null ? {} : { headRepositoryOwner: pr.headRepositoryOwner.login }),
      body: pr.body ?? '',
      files: (pr.files ?? []).map((file) => file.path),
    };
  }

  async readState(source: Extract<TaskSource, { kind: 'pull-request' }>): Promise<PullRequestState> {
    const stdout = await this.run(['pr', 'view', String(source.number), `--repo=github.com/${source.owner}/${source.repo}`, '--json', 'state,mergedAt,headRefOid']);
    const parsed = ghPullRequestState.safeParse(safeJson(stdout));
    if (!parsed.success) throw new TaskStartError('gh_failed', 'gh returned a pull request in a form Agide does not read');
    const { state, mergedAt, headRefOid } = parsed.data;
    return { state, headRefOid, ...(mergedAt == null ? {} : { mergedAt }) };
  }

  private async run(args: readonly string[]): Promise<string> {
    const run = this.options.exec ?? execFileNoShell;
    try {
      const { stdout } = await run(this.options.executable ?? 'gh', args, {
        env: this.options.env(),
        timeoutMs: GH_TIMEOUT_MS,
      });
      return stdout;
    } catch (error) {
      throw ghFailure(error);
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const SIGNED_OUT = /not logged in|gh auth login|authentication/i;

/** A gh that is not signed in gets its own code, so the start dialog can offer the sign-in; every other failure is `gh_failed`. */
function ghFailure(error: unknown): TaskStartError {
  if (error instanceof ExecError) {
    if ((error as { code?: unknown }).code === 'ENOENT' || error.message.includes('ENOENT') || error.message.includes('was not found as an executable') || error.message.includes('is not an executable file at the configured path')) return new TaskStartError('gh_failed', 'gh is not installed or not on the PATH of this app');
    const line = error.firstLine;
    return SIGNED_OUT.test(error.stderr) ? new TaskStartError('gh_not_signed_in', `gh is not signed in: ${line}`) : new TaskStartError('gh_failed', `gh failed: ${line}`);
  }
  return new TaskStartError('gh_failed', `gh failed: ${error instanceof Error ? error.message : String(error)}`);
}
