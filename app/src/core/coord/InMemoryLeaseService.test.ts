import type { Notice } from '../inbox/delivery/types';
import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import { FakeClock, FakeCoordWorld, FakeMeasurer, FakeResources, recordingDelivery } from './fakes';
import { InMemoryLeaseService } from './InMemoryLeaseService';
import { InMemoryMachineDirectory } from './InMemoryMachineLocks';
import { NO_MACHINE_LOCKS, type MachineLocks } from './machineLocks';
import { describeLeasesAcrossProfiles, describeLeaseServiceContract, type LeaseHarness, type LeaseHarnessOptions } from './leaseServiceContract';
import { DEFAULT_COORD_SETTINGS } from './settings';


function inMemory(options: LeaseHarnessOptions = {}): LeaseHarness {
  const clock = options.clock ?? new FakeClock();
  const world = new FakeCoordWorld(clock);
  const measurer = new FakeMeasurer(clock);
  const resources = new FakeResources();
  const notices: Notice[] = [];
  const delivery = recordingDelivery(new InMemoryNoticeDelivery(world), notices);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const service = new InMemoryLeaseService({ clock, settings: () => settings, resources, sessions: world, delivery, measurer, ...(options.machine === undefined ? {} : { machine: options.machine }) });
  return { service, app: service.app, clock, world, measurer, resources, delivery, notices, settings };
}

describeLeaseServiceContract('InMemoryLeaseService', inMemory);

describeLeasesAcrossProfiles('InMemoryLeaseService', () => {
  const directory = new InMemoryMachineDirectory();
  const clock = new FakeClock();
  const instances = new Map<LeaseHarness, { instanceId: string; machine: MachineLocks }>();
  const profile = (profileId: string, instanceId: string): LeaseHarness => {
    const machine = directory.instance({ profileId, instanceId, pid: 100 });
    const harness = inMemory({ clock, machine });
    instances.set(harness, { instanceId, machine });
    return harness;
  };
  return {
    first: profile('work', 'instance-work-1'),
    second: profile('home', 'instance-home-1'),
    kill: (harness) => directory.kill(instances.get(harness)?.instanceId ?? ''),
    machineOf: (harness) => instances.get(harness)?.machine ?? NO_MACHINE_LOCKS,
  };
});
