/** How long Enter keydowns stay swallowed when the keyup never comes. */
export const ENTER_SWALLOW_MS = 1000;

/**
 * The Enter that ran an action may still be down when the action has moved the keyboard: a dialog took it, or it went back to
 * the tree or a page. Its repeats, and a second press before the release, would then act there, for example press the primary
 * button of the dialog the bar opened. After the bar runs an action the window swallows Enter keydowns until the key is
 * released; a timer and the loss of the window's keyboard end it too, so a lost keyup cannot swallow the next Enter for good.
 *
 * The key counts as held from the action until its keyup or the limit. A native view takes the keyboard from the window, so the
 * view must not get it while the key is held: its keys never reach the swallowing, and the repeats would act in the page.
 * `afterRelease` holds that step back.
 */
export class EnterSwallow {
  private armed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private waiting: (() => void)[] = [];

  arm(): void {
    this.stop();
    this.armed = true;
    this.timer = setTimeout(() => this.release(), ENTER_SWALLOW_MS);
  }

  /** The key went up or the limit passed: the swallowing ends and what waited for the release runs. */
  release(): void {
    this.stop();
    for (const run of this.waiting.splice(0)) run();
  }

  /** The window lost the keyboard, and the keyup would go elsewhere: the swallowing ends. The key still counts as held until its keyup or the limit. */
  lose(): void {
    this.armed = false;
  }

  /** Ends the swallowing and drops what waited for the release, for a host that goes away. */
  dispose(): void {
    this.stop();
    this.waiting = [];
  }

  /** Runs the step at once when no key is held, otherwise when the key is released or the limit passes. */
  afterRelease(run: () => void): void {
    if (this.timer === undefined) run();
    else this.waiting.push(run);
  }

  swallows(event: { readonly key: string }): boolean {
    return this.armed && event.key === 'Enter';
  }

  private stop(): void {
    this.armed = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
