import { describe, expect, it } from 'vitest';
import { pendingRow } from './extensionStoreContract';
import { InMemoryExtensionStore } from './InMemoryExtensionStore';
import type { ImportCandidate } from './types';
import { LatestOffers, newerOffers } from './updateOffers';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

const candidate = (extensionId: string, version: string): ImportCandidate => ({ extensionId, browser: 'chrome', profileFolder: 'Default', version, writtenAt: '2026-11-10T08:00:00.000Z' });

function storeWithApproved(version: string): InMemoryExtensionStore {
  const store = new InMemoryExtensionStore();
  store.insert(pendingRow({ extensionId: ID, version, treeSeed: version }));
  store.approve(ID, version, store.pending(ID)!.treeHash, '2026-11-11T08:00:00.000Z');
  return store;
}

describe('newerOffers', () => {
  it('offers nothing for an extension that has no row, even when a browser holds it', () => {
    expect(newerOffers([candidate(OTHER, '9.0')], storeWithApproved('1.0')), 'no row, no offer').toEqual([]);
  });

  it('offers nothing when the browsers hold only the approved version', () => {
    expect(newerOffers([candidate(ID, '1.0')], storeWithApproved('1.0')), 'the approved version is not an update').toEqual([]);
  });
});

describe('newerOffers and the version that waits for approval', () => {
  it('offers only a version newer than the pending one', () => {
    const store = storeWithApproved('1.0');
    store.insert(pendingRow({ extensionId: ID, version: '3.0', treeSeed: '3.0' }));
    expect(newerOffers([candidate(ID, '2.0')], store), '2.0 is older than the pending 3.0').toEqual([]);
    expect(newerOffers([candidate(ID, '4.0'), candidate(ID, '2.0')], store).map((offer) => offer.version), 'a newer one is offered').toEqual(['4.0']);
  });
});

describe('LatestOffers', () => {
  it('keeps only the offers of the last scan', () => {
    const offers = new LatestOffers();
    offers.found(offers.begin(), [candidate(ID, '2.0')]);
    offers.found(offers.begin(), [candidate(ID, '3.0')]);
    expect(offers.current().map((offer) => offer.version), 'the scan before is forgotten').toEqual(['3.0']);
  });

  it('keeps the result of the scan that started later when an earlier one ends after it', () => {
    const offers = new LatestOffers();
    const earlier = offers.begin();
    const later = offers.begin();
    offers.found(later, [candidate(ID, '3.0')]);
    offers.found(earlier, [candidate(ID, '2.0')]);
    expect(offers.current().map((offer) => offer.version), 'the later scan stays').toEqual(['3.0']);
  });
});
