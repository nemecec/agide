import { describe, expect, it } from 'vitest';
import type { Lease } from '../types';
import { SqliteLeaseLog } from './SqliteLeaseLog';
import { coordDatabase } from './testing';

const base = { reason: 'e2e run', requestedAt: '2026-12-06T09:00:00.000Z', parts: [{ resourceId: 'disk-home', amount: 2048 }] };

describe('SqliteLeaseLog (coordinates: coord_lease_log of migration 1)', () => {
  it('round-trips the ended leases of each holder kind, newest first', () => {
    let now = new Date('2026-12-06T10:00:00.000Z');
    const log = new SqliteLeaseLog(coordDatabase(), () => now);
    const leases: Lease[] = [
      { ...base, leaseId: 'lease_a', holder: { kind: 'session', sessionId: 's1' }, state: 'ended', endReason: 'max_hold', grantedAt: '2026-12-06T09:00:01.000Z', endedAt: '2026-12-06T09:30:00.000Z', reportedUse: 512 },
      { ...base, leaseId: 'lease_b', holder: { kind: 'app', label: 'review-check', runId: 'run-7' }, reason: 'review-check', state: 'ended', endReason: 'app_stopped', endedAt: '2026-12-06T09:40:00.000Z' },
      { ...base, leaseId: 'lease_c', holder: { kind: 'user' }, state: 'ended', endReason: 'user', grantedAt: '2026-12-06T09:00:01.000Z', endedAt: '2026-12-06T09:50:00.000Z', userMessage: 'I need the disk' },
    ];
    for (const lease of leases) log.write(lease);
    expect(log.list({ limit: 10 }), 'read back with the run of the app and the message of the user').toEqual([leases[2], leases[1], leases[0]]);
    expect(log.list({ limit: 1 }).map((lease) => lease.leaseId), 'the limit').toEqual(['lease_c']);
    expect(log.list({ since: '2026-12-06T09:35:00.000Z', limit: 10 }).map((lease) => lease.leaseId), 'since').toEqual(['lease_c', 'lease_b']);
    now = new Date('2026-12-13T09:45:00.000Z');
    expect(log.list({ limit: 10 }).map((lease) => lease.leaseId), 'seven days after their end the older ones are gone').toEqual(['lease_c']);
  });

  it('keeps a row that is there and writes one that is missing, and reads past the retention without deleting', () => {
    let now = new Date('2026-12-06T10:00:00.000Z');
    const db = coordDatabase();
    const log = new SqliteLeaseLog(db, () => now);
    const ended: Lease = { ...base, leaseId: 'lease_k', holder: { kind: 'session', sessionId: 's1' }, state: 'ended', endReason: 'released', endedAt: '2026-12-06T09:30:00.000Z' };
    log.write(ended);
    log.keep({ ...ended, endReason: 'idle' });
    expect(log.find('lease_k')?.endReason, 'the written row stays').toBe('released');
    log.keep({ ...ended, leaseId: 'lease_m' });
    expect(log.find('lease_m')?.leaseId, 'a missing row is written').toBe('lease_m');
    now = new Date('2026-12-14T10:00:00.000Z');
    expect([log.find('lease_k'), log.list({ limit: 10 })], 'past the retention: not answered').toEqual([undefined, []]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM coord_lease_log').get(), 'reads delete nothing').toEqual({ n: 2 });
    expect(log.prune(), 'the prune removes them').toBe(2);
  });

  it.each(['null', '{}', '[null]', '[{"resourceId":"disk-home"}]'])('lists a lease whose parts read %s without parts, with its holder and its end', (parts) => {
    const db = coordDatabase();
    const log = new SqliteLeaseLog(db, () => new Date('2026-12-06T10:00:00.000Z'));
    for (const leaseId of ['lease_a', 'lease_b']) log.write({ ...base, leaseId, holder: { kind: 'session', sessionId: 's1' }, state: 'ended', endReason: 'released', endedAt: '2026-12-06T09:30:00.000Z' });
    db.prepare("UPDATE coord_lease_log SET parts = ? WHERE lease_id = 'lease_a'").run(parts);
    expect(log.list({ limit: 10 }).map((lease) => [lease.leaseId, lease.parts]), 'the history').toEqual([['lease_a', []], ['lease_b', base.parts]]);
    expect(log.find('lease_a'), 'the holder that asks for it').toMatchObject({ holder: { kind: 'session', sessionId: 's1' }, parts: [], state: 'ended', endReason: 'released' });
  });

  it('writes nothing for a lease that has not ended', () => {
    const log = new SqliteLeaseLog(coordDatabase(), () => new Date('2026-12-06T10:00:00.000Z'));
    log.write({ ...base, leaseId: 'lease_q', holder: { kind: 'session', sessionId: 's1' }, state: 'held' });
    expect(log.list({ limit: 10 }), 'empty').toEqual([]);
  });
});
