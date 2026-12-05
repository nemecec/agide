import type { ResolvedExtensionSettings } from '../../../core/browser/extensions/settings';
import type { ExtensionId, ExtensionInstaller, ExtensionStore, ImportCandidate, UpdateOffer } from '../../../core/browser/extensions/types';
import { bestOffer, offerOf, ScanTickets, type OfferSource } from '../../../core/browser/extensions/updateOffers';
import type { NewItem } from '../../../core/inbox/types';
import type { RunCatalog } from './extensionState';
import { extensionIdOfUpdateKey, offerNotice, updateKey } from './startNotices';

export interface UpdateMonitorDeps {
  readonly installer: Pick<ExtensionInstaller, 'scan'>;
  readonly store: ExtensionStore;
  readonly catalog: RunCatalog;
  readonly settings: () => Pick<ResolvedExtensionSettings, 'scanIntervalMinutes' | 'scanBrowsersAtStart'>;
  /** Posts an inbox item and answers whether the inbox took it. */
  readonly post: (item: NewItem) => boolean;
  /** Resolves the open inbox item with this dedupe key, if there is one, and answers whether the inbox took the change. */
  readonly resolve: (dedupeKey: string) => boolean;
  /** The dedupe keys of the open update items in the inbox, also those that an earlier run posted; `undefined` when the inbox could not be read. */
  readonly openKeys: () => readonly string[] | undefined;
  readonly log: (error: unknown) => void;
}

const MINUTE_MS = 60_000;

/**
 * The offers of newer versions in the Chrome and Ardia profiles while Agide runs. It keeps the offers of the last scan, which
 * the status reads, and holds one `update` item in the inbox per imported extension: the item of the newest version that is newer
 * than the approved one and than the version that waits for approval. Each change sweeps the open update items of the inbox,
 * those of earlier runs included. Until the browsers were looked at, by a scan or by the checks at start with the start scan on,
 * the sweep only resolves the items of extensions that are no longer imported. After that, an item that is not the one of a
 * current best offer is resolved, and a best offer without an open item is posted. An item that was resolved is not posted again
 * while its version stays the best offer of the run; a version that is found again after a scan lost it, or that is still the
 * best offer at the next start, is offered again. An item whose resolve fails holds back the new item of its extension until
 * a later sweep resolves it, and a sweep that cannot read the inbox changes nothing. A key that `updateKey` did not make is left
 * alone. A scan runs every `scanIntervalMinutes` from an unref'd timer; 0 runs none, a timer that comes due
 * while a scan of the timer runs waits for the next interval, and a failed scan keeps the offers it had and the timer. Scans take
 * a ticket when they start, so a scan that ends after a newer one does not replace its result.
 */
export class UpdateMonitor implements OfferSource {
  private latest: readonly UpdateOffer[] = [];
  private scanned = false;
  /** Whether a scan or the checks at start looked at the browsers, so the offers say which items still hold. */
  private looked = false;
  /** The key posted for each extension in this run, so an item resolved while its version stays the best offer is not posted again in this run. */
  private readonly posted = new Map<ExtensionId, string>();
  private readonly tickets = new ScanTickets();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private scanning = false;
  private closed = false;

  constructor(private readonly deps: UpdateMonitorDeps) {}

  current(): readonly UpdateOffer[] {
    return this.latest;
  }

  begin(): number {
    return this.tickets.begin();
  }

  found(ticket: number, candidates: readonly ImportCandidate[]): void {
    if (!this.tickets.apply(ticket)) return;
    this.scanned = true;
    this.looked = true;
    this.latest = candidates.map(offerOf);
    this.reconcile();
  }

  /** The offers of the checks at start; a scan that ended before them is newer and stays. */
  started(offers: readonly UpdateOffer[]): void {
    if (!this.scanned) this.latest = offers;
    if (this.deps.settings().scanBrowsersAtStart) this.looked = true;
    this.reconcile();
  }

  /** Brings the inbox items in line with the offers and the rows of the store, after a scan or a change of an extension. */
  reconcile(): void {
    if (this.closed) return;
    const listed = this.deps.openKeys();
    if (listed === undefined) return;
    const open = new Set(listed);
    const { store } = this.deps;
    const imported = new Set(store.list().map((row) => row.extensionId));
    const wanted = new Map<ExtensionId, { readonly key: string; readonly offer: UpdateOffer }>();
    for (const id of this.looked ? imported : []) {
      const best = bestOffer(this.latest.filter((offer) => offer.extensionId === id), store.approved(id) ?? null, store.pending(id) ?? null);
      if (best !== null) wanted.set(id, { key: updateKey(best), offer: best });
    }
    const wantedKeys = new Set([...wanted.values()].map((entry) => entry.key));
    const held = new Set<ExtensionId>();
    for (const key of new Set([...open, ...this.posted.values()])) {
      const id = extensionIdOfUpdateKey(key);
      if (id === undefined || wantedKeys.has(key) || (!this.looked && imported.has(id))) continue;
      if (!this.deps.resolve(key)) held.add(id);
    }
    for (const [id, key] of this.posted) if (wanted.get(id)?.key !== key && !held.has(id)) this.posted.delete(id);
    for (const [id, { key, offer }] of wanted) {
      if (held.has(id) || open.has(key) || this.posted.get(id) === key) continue;
      if (this.deps.post(offerNotice(offer, this.deps.catalog))) this.posted.set(id, key);
    }
  }

  /** Starts the timer again from the settings: a change of the interval takes effect at once. */
  schedule(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const minutes = this.deps.settings().scanIntervalMinutes;
    if (this.closed || minutes <= 0) return;
    this.timer = setTimeout(() => void this.tick(), minutes * MINUTE_MS);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    this.timer = undefined;
    if (this.scanning) {
      this.schedule();
      return;
    }
    this.scanning = true;
    try {
      if (this.deps.store.list().length > 0) {
        const ticket = this.begin();
        this.found(ticket, await this.deps.installer.scan());
      }
    } catch (error) {
      this.deps.log(error);
    } finally {
      this.scanning = false;
      if (this.timer === undefined) this.schedule();
    }
  }

  dispose(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
