import type { GhPullRequestReader, PullRequestState } from '../tasks/GhPullRequestReader';
import { parseTaskSource } from '../tasks/parseSource';
import { TaskStartError } from '../tasks/types';
import type { PullRequestReads } from './types';

export const READS_PER_SWEEP = 20;
export const READ_LIFE_MS = 15 * 60_000;

export class PullRequests {
  private readonly turns = new Map<string, number>();
  private readonly answers = new Map<string, { readonly at: number; readonly state: PullRequestState }>();
  private turn = 0;

  constructor(private readonly deps: { readonly reader: Pick<GhPullRequestReader, 'readState'>; readonly now: () => Date }) {}

  /** Reserves turns immediately, including references whose earlier checks keep their match. */
  round(refs: readonly string[]): PullRequestReads {
    const selected = [...new Set(refs)].sort((a, b) => (this.turns.get(a) ?? 0) - (this.turns.get(b) ?? 0)).slice(0, READS_PER_SWEEP);
    const allowed = new Set(selected);
    for (const ref of selected) this.turns.set(ref, ++this.turn);
    const pending = new Map<string, Promise<PullRequestState | 'later' | undefined>>();
    let signedOut = false;
    const read = async (ref: string): Promise<PullRequestState | 'later' | undefined> => {
      const stored = this.answers.get(ref);
      const age = stored === undefined ? Infinity : this.deps.now().getTime() - stored.at;
      if (stored !== undefined && age >= 0 && age < READ_LIFE_MS) return stored.state;
      if (!allowed.has(ref)) return 'later';
      if (signedOut) return undefined;
      const state = await this.read(ref, () => { signedOut = true; });
      if (state !== undefined) this.answers.set(ref, { at: this.deps.now().getTime(), state });
      return state;
    };
    return { read: (ref) => {
      let answer = pending.get(ref);
      if (answer === undefined) {
        answer = read(ref);
        pending.set(ref, answer);
      }
      return answer;
    } };
  }

  /** Approval reads have no stored answer and no turn limit. */
  fresh(): PullRequestReads {
    return { read: (ref) => this.read(ref, () => {}) };
  }

  private async read(ref: string, signedOut: () => void): Promise<PullRequestState | undefined> {
    try {
      const source = parseTaskSource(ref);
      if (source.kind !== 'pull-request') return undefined;
      return await this.deps.reader.readState(source);
    } catch (error) {
      if (error instanceof TaskStartError && error.code === 'gh_not_signed_in') signedOut();
      return undefined;
    }
  }
}
