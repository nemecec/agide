import { afterAll } from 'vitest';
import { InMemoryNoticeDelivery } from '../../inbox/delivery/InMemoryNoticeDelivery';
import type { Notice } from '../../inbox/delivery/types';
import { FakeClock, FakeCoordWorld, FakeMeasurer, FakeResources, recordingDelivery } from '../fakes';
import { InMemoryLeaseService } from '../InMemoryLeaseService';
import { describeLeasesAcrossProfiles, type LeaseHarness } from '../leaseServiceContract';
import { NO_MACHINE_LOCKS, type MachineLocks } from '../machineLocks';
import { DEFAULT_COORD_SETTINGS } from '../settings';
import { LockdirKit } from './lockdirTestKit';
import type { SqliteMachineLocks } from './SqliteMachineLocks';

// Two lease services of one process over one SQLite lock directory: each service stands for a profile process.

const kit = new LockdirKit();
afterAll(() => kit.cleanUp());

function profile(clock: FakeClock, machine: MachineLocks): LeaseHarness {
  const world = new FakeCoordWorld(clock);
  const measurer = new FakeMeasurer(clock);
  const resources = new FakeResources();
  const notices: Notice[] = [];
  const delivery = recordingDelivery(new InMemoryNoticeDelivery(world), notices);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const service = new InMemoryLeaseService({ clock, settings: () => settings, resources, sessions: world, delivery, measurer, machine });
  return { service, app: service.app, clock, world, measurer, resources, delivery, notices, settings };
}

describeLeasesAcrossProfiles('InMemoryLeaseService over SqliteMachineLocks', () => {
  const directory = kit.directory();
  const clock = new FakeClock();
  const machines = new Map<LeaseHarness, SqliteMachineLocks>();
  const pair = (profileId: string): LeaseHarness => {
    const machine = kit.instance(directory, { profileId });
    const harness = profile(clock, machine);
    machines.set(harness, machine);
    return harness;
  };
  return {
    first: pair('work'),
    second: pair('home'),
    kill: (harness) => machines.get(harness)?.abandon(),
    machineOf: (harness) => machines.get(harness) ?? NO_MACHINE_LOCKS,
  };
});
