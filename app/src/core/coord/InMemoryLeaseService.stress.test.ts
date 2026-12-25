import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import type { Notice, NoticeDelivery } from '../inbox/delivery/types';
import { FakeCoordWorld, FakeMeasurer, FakeResources } from './fakes';
import { InMemoryLeaseService } from './InMemoryLeaseService';
import { InMemoryMachineDirectory } from './InMemoryMachineLocks';
import { describeLeaseStress, stressSettings, type StressMachine } from './leaseStressContract';
import { DEFAULT_COORD_SETTINGS } from './settings';

/** A planner that tells the suite of each notice before it passes it on. */
function observedDelivery(inner: NoticeDelivery, onNotice: (notice: Notice) => void): NoticeDelivery {
  return { enqueue: (notice) => (onNotice(notice), inner.enqueue(notice)), cancel: (recordId) => inner.cancel(recordId), takeContext: (sessionId) => inner.takeContext(sessionId), flush: (sessionId) => inner.flush(sessionId), retry: (sessionId) => inner.retry(sessionId) };
}

function machine(): StressMachine {
  const directory = new InMemoryMachineDirectory();
  return {
    profile: (identity, clock, settings, onNotice) => {
      const world = new FakeCoordWorld(clock);
      const measurer = new FakeMeasurer(clock);
      const resources = new FakeResources();
      const machineLocks = directory.instance(identity);
      const service = new InMemoryLeaseService({ clock, settings: () => settings, resources, sessions: world, delivery: observedDelivery(new InMemoryNoticeDelivery(world), onNotice), measurer, machine: machineLocks });
      return { service, app: service.app, world, measurer, resources, machine: machineLocks, queue: () => service.queued() };
    },
    kill: (instanceId) => directory.kill(instanceId),
  };
}

describeLeaseStress('InMemoryLeaseService', machine, { settings: stressSettings(DEFAULT_COORD_SETTINGS) });
