// A slice can verify a checkpoint prefix and retry from zero when the file changed.
const SCAN_SLICE_BYTES = 1024 * 1024;
const CHECKPOINT_PREFIX_BYTES = 256;
const SLICE_RESERVATION = 2 * (SCAN_SLICE_BYTES + CHECKPOINT_PREFIX_BYTES);
export const REF_SCAN_TURN_BYTES = SLICE_RESERVATION;

export const nextScanTurn = () => new Promise<void>(resolve => setImmediate(resolve));

/** Grants scanner slices in arrival order, including slices requested by imports. */
export class ScanTurns {
  private remaining = REF_SCAN_TURN_BYTES;
  private closed = false;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly nextTurn: () => Promise<void>) {}

  take(): void | Promise<void> {
    if (this.closed) return;
    if (this.remaining < SLICE_RESERVATION) return new Promise(resolve => this.waiting.push(resolve));
    const first = this.remaining === REF_SCAN_TURN_BYTES;
    this.remaining -= SLICE_RESERVATION;
    if (first) void this.advance();
  }

  private async advance(): Promise<void> {
    do {
      await this.nextTurn();
      this.remaining = REF_SCAN_TURN_BYTES;
      while (!this.closed && this.waiting.length && this.remaining >= SLICE_RESERVATION) {
        this.remaining -= SLICE_RESERVATION;
        this.waiting.shift()!();
      }
    } while (!this.closed && this.remaining < REF_SCAN_TURN_BYTES);
  }

  close(): void {
    this.closed = true;
    for (const resume of this.waiting.splice(0)) resume();
  }
}
