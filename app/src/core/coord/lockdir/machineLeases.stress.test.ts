import { afterAll } from 'vitest';
import { InMemoryNoticeDelivery } from '../../inbox/delivery/InMemoryNoticeDelivery';
import type { Notice, NoticeDelivery } from '../../inbox/delivery/types';
import { FakeCoordWorld, FakeMeasurer, FakeResources } from '../fakes';
import { InMemoryLeaseService } from '../InMemoryLeaseService';
import { describeLeaseStress, stressSettings, type StressMachine } from '../leaseStressContract';
import { DEFAULT_COORD_SETTINGS } from '../settings';
import { LockdirKit } from './lockdirTestKit';
import type { SqliteMachineLocks } from './SqliteMachineLocks';

// The lease stress over the SQLite lock directory: the profiles of a sequence are lease services of this process, each with an
// instance of its own over one directory. A sequence's directory and connections go when the next sequence starts.

/** A planner that tells the suite of each notice before it passes it on. */
function observedDelivery(inner: NoticeDelivery, onNotice: (notice: Notice) => void): NoticeDelivery {
  return { enqueue: (notice) => (onNotice(notice), inner.enqueue(notice)), cancel: (recordId) => inner.cancel(recordId), takeContext: (sessionId) => inner.takeContext(sessionId), flush: (sessionId) => inner.flush(sessionId), retry: (sessionId) => inner.retry(sessionId) };
}

let previous: LockdirKit | undefined;
afterAll(() => previous?.cleanUp());

function machine(): StressMachine {
  previous?.cleanUp();
  const kit = new LockdirKit();
  previous = kit;
  const directory = kit.directory();
  const instances = new Map<string, SqliteMachineLocks>();
  return {
    profile: (identity, clock, settings, onNotice) => {
      const world = new FakeCoordWorld(clock);
      const measurer = new FakeMeasurer(clock);
      const resources = new FakeResources();
      const machineLocks = kit.instance(directory, identity);
      instances.set(identity.instanceId, machineLocks);
      const service = new InMemoryLeaseService({ clock, settings: () => settings, resources, sessions: world, delivery: observedDelivery(new InMemoryNoticeDelivery(world), onNotice), measurer, machine: machineLocks });
      return { service, app: service.app, world, measurer, resources, machine: machineLocks, queue: () => service.queued() };
    },
    kill: (instanceId) => instances.get(instanceId)?.abandon(),
  };
}

describeLeaseStress('InMemoryLeaseService over SqliteMachineLocks', machine, { settings: stressSettings(DEFAULT_COORD_SETTINGS) });
