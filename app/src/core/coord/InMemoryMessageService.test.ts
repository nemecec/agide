import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import { FakeClock, FakeCoordWorld, FakeReachGrants } from './fakes';
import { InMemoryMessageService } from './InMemoryMessageService';
import { describeMessageServiceContract } from './messageServiceContract';
import { DEFAULT_COORD_SETTINGS } from './settings';

describeMessageServiceContract('InMemoryMessageService', () => {
  const clock = new FakeClock();
  const world = new FakeCoordWorld(clock);
  const delivery = new InMemoryNoticeDelivery(world);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const grants = new FakeReachGrants();
  const service = new InMemoryMessageService({ clock, settings: () => settings, facts: world, delivery, reach: grants });
  return { service, clock, world, delivery, settings, grants };
});
