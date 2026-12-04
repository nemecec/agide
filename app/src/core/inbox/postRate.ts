/** `inbox_post` rate of 0021 section 8: this many posts per session in the window, then they coalesce. */
export const POST_LIMIT = 10;
export const POST_WINDOW_MS = 10 * 60_000;

/**
 * The post rate of each session (0021 section 8, 0043 sections 4.4 and 7). `inbox_post` and `inbox_ask` take from the same
 * counter, so a session cannot flood the inbox by switching between the two: past the limit a post coalesces into the
 * "more updates" item and a question is refused.
 */
export class PostRate {
  private readonly posted = new Map<string, number[]>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Counts one item of the session and returns true, or returns false without counting once the window is full. */
  take(sessionId: string): boolean {
    const time = this.now().getTime();
    const recent = (this.posted.get(sessionId) ?? []).filter((at) => at > time - POST_WINDOW_MS);
    this.posted.set(sessionId, recent);
    if (recent.length >= POST_LIMIT) return false;
    recent.push(time);
    return true;
  }

  /** Gives back the newest place of the session, for an item that `take` counted and that was then refused. */
  giveBack(sessionId: string): void {
    this.posted.get(sessionId)?.pop();
  }
}
