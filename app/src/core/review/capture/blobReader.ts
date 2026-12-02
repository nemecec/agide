import type { SwarmId } from '../../swarm/index';
import type { BlobReader } from '../types';
import { GuardedGit, ReviewGitError, type GitExec } from './guardedGit';

/** The object names git writes: 40 hexadecimal digits, or 64 in a repository that uses SHA-256. Nothing else reaches the command line. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
/** `git cat-file` exits with this code for an object that is not in the repository or not of the asked type. */
const NO_SUCH_OBJECT = 128;

export interface GitBlobReaderDeps {
  /** The user's repository of a swarm; undefined for a swarm that has none. */
  readonly repoPathOf: (swarmId: SwarmId) => string | undefined;
  readonly exec?: GitExec;
}

/**
 * Reads the text of blobs of a swarm's repository through the guarded Git of the capture (0047 sections 5.1 and 5.10):
 * no program that the repository's configuration or attributes name runs, and the content comes as stored, with no
 * filter applied. A blob that is not in the repository, a blob with a zero byte and a blob over the caller's limit
 * answer as `missing`, `binary` and `too_large`; the size is asked before the content, so a large blob is never read.
 */
export class GitBlobReader implements BlobReader {
  private readonly commonDirs = new Map<string, string>();

  constructor(private readonly deps: GitBlobReaderDeps) {}

  async text(swarmId: SwarmId, blobId: string, maxBytes: number): ReturnType<BlobReader['text']> {
    if (!OBJECT_ID.test(blobId)) return { ok: false, reason: 'missing' };
    const repoPath = this.deps.repoPathOf(swarmId);
    if (repoPath === undefined) return { ok: false, reason: 'missing' };
    const git = await GuardedGit.open(await this.commonDirOf(repoPath), { ...(this.deps.exec === undefined ? {} : { exec: this.deps.exec }) });
    const size = await unlessMissing(async () => Number((await git.text(['cat-file', '-s', blobId])).trim()));
    if (size === undefined || !Number.isSafeInteger(size)) return { ok: false, reason: 'missing' };
    if (size > maxBytes) return { ok: false, reason: 'too_large' };
    const content = await unlessMissing(() => git.bytes(['cat-file', 'blob', blobId]));
    if (content === undefined) return { ok: false, reason: 'missing' };
    if (content.includes(0)) return { ok: false, reason: 'binary' };
    return { ok: true, text: content.toString('utf8'), bytes: content.length };
  }

  private async commonDirOf(repoPath: string): Promise<string> {
    const known = this.commonDirs.get(repoPath);
    if (known !== undefined) return known;
    const found = await GuardedGit.commonDirOf(repoPath, this.deps.exec);
    this.commonDirs.set(repoPath, found);
    return found;
  }
}

/** The result of `run`, or undefined when git says there is no such object; any other failure is the caller's. */
async function unlessMissing<T>(run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ReviewGitError && error.exitCode === NO_SUCH_OBJECT) return undefined;
    throw error;
  }
}
