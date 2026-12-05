import { compareVersions } from './permissionRules';
import { PROFILE_BROWSERS, sourceKindOf } from './profileBrowsers';
import type { ExtensionStore, ExtensionVersion, ImportCandidate, UpdateOffer } from './types';

/**
 * The order of the candidates of a scan: the higher version first; for the same version the folder the browser wrote later; then
 * Chrome before Ardia; then the profile folder name.
 */
export function compareCandidates(a: ImportCandidate, b: ImportCandidate): number {
  return (
    compareVersions(b.version, a.version) ||
    (a.writtenAt < b.writtenAt ? 1 : a.writtenAt > b.writtenAt ? -1 : 0) ||
    PROFILE_BROWSERS.indexOf(a.browser) - PROFILE_BROWSERS.indexOf(b.browser) ||
    (a.profileFolder < b.profileFolder ? -1 : a.profileFolder > b.profileFolder ? 1 : 0)
  );
}

/** The offer of a candidate: the source names the browser by its kind, the profile folder and the profile's display name. */
export const offerOf = (candidate: ImportCandidate): UpdateOffer => ({
  extensionId: candidate.extensionId,
  version: candidate.version,
  source: { kind: sourceKindOf(candidate.browser), profile: candidate.profileFolder, ...(candidate.profileName === undefined ? {} : { profileName: candidate.profileName }) },
});

/**
 * The newest offer that is newer than the approved version and newer than the version that waits for approval; of two offers of
 * one version, the first.
 */
export function bestOffer(offers: readonly UpdateOffer[], approved: ExtensionVersion | null, pending: ExtensionVersion | null): UpdateOffer | null {
  let best: UpdateOffer | null = null;
  for (const offer of offers) {
    if (approved !== null && compareVersions(offer.version, approved.version) <= 0) continue;
    if (pending !== null && compareVersions(offer.version, pending.version) <= 0) continue;
    if (best === null || compareVersions(offer.version, best.version) > 0) best = offer;
  }
  return best;
}

/** For each extension that has a row, the best offer among the candidates of a scan, which come in the order of `compareCandidates`. */
export function newerOffers(candidates: readonly ImportCandidate[], store: ExtensionStore): UpdateOffer[] {
  const offers: UpdateOffer[] = [];
  for (const id of new Set(store.list().map((row) => row.extensionId))) {
    const best = bestOffer(candidates.filter((candidate) => candidate.extensionId === id).map(offerOf), store.approved(id) ?? null, store.pending(id) ?? null);
    if (best !== null) offers.push(best);
  }
  return offers;
}

/**
 * Where the handlers keep the offers of the last scan: the status reads them, and the scan command hands them its candidates. A
 * scan takes a ticket from `begin` when it starts and hands it to `found` with its candidates; a scan that started before the
 * last one applied is ignored, so two scans that end out of order leave the newer result.
 */
export interface OfferSource {
  current(): readonly UpdateOffer[];
  begin(): number;
  found(ticket: number, candidates: readonly ImportCandidate[]): void;
}

/** The tickets of the scans: each start takes the next number, and a result applies only when its ticket is newer than the last one applied. */
export class ScanTickets {
  private issued = 0;
  private applied = 0;

  begin(): number {
    this.issued += 1;
    return this.issued;
  }

  /** Whether the result of this ticket is newer than every result applied before; if so, it counts as applied. */
  apply(ticket: number): boolean {
    if (ticket <= this.applied) return false;
    this.applied = ticket;
    return true;
  }
}

/** The offers of the last scan, kept in memory. */
export class LatestOffers implements OfferSource {
  private latest: readonly UpdateOffer[] = [];
  private readonly tickets = new ScanTickets();

  current(): readonly UpdateOffer[] {
    return this.latest;
  }

  begin(): number {
    return this.tickets.begin();
  }

  found(ticket: number, candidates: readonly ImportCandidate[]): void {
    if (this.tickets.apply(ticket)) this.latest = candidates.map(offerOf);
  }
}
