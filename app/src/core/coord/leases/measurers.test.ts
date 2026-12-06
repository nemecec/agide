import { describe, expect, it } from 'vitest';
import { builtinDefinition } from '../builtins';
import { FakeClock, FakeResources } from '../fakes';
import type { CoordEvent } from '../types';
import { CoordMeasurer, DISK_READ_TIMEOUT_MS, dockerDiskMiB, freeMiB, parseDockerSize, type MeasureIo, type VolumeStats } from './measurers';

/** `docker system df --format '{{json .}}'` as Docker Desktop 4 prints it. */
const DOCKER_DF = [
  '{"Active":"5","Reclaimable":"3.1GB (25%)","Size":"12.3GB","TotalCount":"21","Type":"Images"}',
  '{"Active":"1","Reclaimable":"0B (0%)","Size":"512MB","TotalCount":"3","Type":"Containers"}',
  '{"Active":"2","Reclaimable":"0B","Size":"1.2kB","TotalCount":"2","Type":"Local Volumes"}',
  '{"Active":"0","Reclaimable":"4.9GB","Size":"4.9GB","TotalCount":"80","Type":"Build Cache"}',
  '',
].join('\n');

describe('the measurers (coordinates: statfs and docker system df)', () => {
  it('reads the free space a process may use in whole MiB', () => {
    expect(freeMiB({ bavail: 2_621_440, bsize: 4096 }), 'blocks times the block size').toBe(10_240);
    expect(freeMiB({ bavail: 2_621_441n, bsize: 4096n }), 'big integers, rounded down').toBe(10_240);
  });

  it('reads the sizes docker prints in decimal and binary units', () => {
    expect(parseDockerSize('17.7GB'), 'GB').toBe(17.7e9);
    expect(parseDockerSize('512MB'), 'MB').toBe(512e6);
    expect(parseDockerSize('1.2kB'), 'kB').toBe(1200);
    expect(parseDockerSize('0B'), 'B').toBe(0);
    expect(parseDockerSize('2GiB'), 'GiB').toBe(2 * 1024 ** 3);
    expect(parseDockerSize('lots'), 'unknown text').toBeUndefined();
    expect(parseDockerSize('3PiB'), 'a unit of the right form that docker does not print').toBeUndefined();
  });

  it("adds Docker's images, containers, volumes and build cache in MiB", () => {
    expect(dockerDiskMiB(DOCKER_DF), 'the four sizes').toBe(Math.round((12.3e9 + 512e6 + 1200 + 4.9e9) / 1024 ** 2));
    expect(dockerDiskMiB('Cannot connect to the Docker daemon'), 'no size').toBeUndefined();
    expect(dockerDiskMiB('{"Type":"Images","Size":"n/a"}\n{"Type":"Containers","Size":"1MB"}'), 'a line it cannot read is skipped').toBe(1);
    expect(dockerDiskMiB('null\n{"Type":"Images","Size":12}\n{"Type":"Volumes","Size":"3XB"}\n{"Size":"2MB"}'), 'no object, a number, an unknown unit').toBe(2);
  });
});

function setup(io: Partial<MeasureIo> = {}) {
  const clock = new FakeClock();
  const resources = new FakeResources();
  const events: CoordEvent[] = [];
  const stats = new Map<string, VolumeStats>();
  let docker: (signal: AbortSignal) => Promise<string> = async () => DOCKER_DF;
  let started = 0;
  const measurer = new CoordMeasurer({
    clock,
    resources,
    io: {
      statfs: async (path) => {
        const found = stats.get(path);
        if (found === undefined) throw new Error(`ENOENT ${path}`);
        return found;
      },
      dockerDf: (signal) => docker(signal),
      appStarted: () => started,
      ...io,
    },
    emit: (event) => events.push(event),
  });
  return {
    clock,
    resources,
    events,
    measurer,
    setFree: (path: string, mib: number) => stats.set(path, { bavail: mib * 256, bsize: 4096 }),
    setDocker: (run: (signal: AbortSignal) => Promise<string>) => (docker = run),
    setStarted: (count: number) => (started = count),
  };
}

describe('CoordMeasurer', () => {
  it('measures each disk resource by the volume of its folder and announces a changed figure once', async () => {
    const h = setup();
    const disk = h.resources.disk('disk-home', 3072);
    h.setFree('/home/u', 9000);
    expect(h.measurer.figure(disk), 'no figure before the first poll').toBeUndefined();
    await h.measurer.pollDisks();
    expect(h.measurer.figure(disk), 'the free MiB with its time').toEqual({ value: 9000, at: h.clock.now().toISOString() });
    await h.measurer.pollDisks();
    expect(h.events, 'one announcement for one value').toEqual([{ type: 'coord.figure_changed', resourceId: 'disk-home', value: 9000, at: h.clock.now().toISOString() }]);
    h.setFree('/home/u', 8000);
    await h.measurer.pollDisks();
    expect(h.events.map((event) => (event.type === 'coord.figure_changed' ? event.value : undefined)), 'the new value').toEqual([9000, 8000]);
  });

  it('drops the figure of a volume it cannot read, and of a resource that is gone', async () => {
    const h = setup();
    const disk = h.resources.disk('disk-home', 3072, { measure: { source: 'disk', folder: '/gone', floorMiB: 3072 } });
    await h.measurer.pollDisks();
    expect(h.measurer.figure(disk), 'no figure for an unreadable folder').toBeUndefined();
    h.setFree('/gone', 100);
    await h.measurer.pollDisks();
    expect(h.measurer.figure(disk)?.value, 'read').toBe(100);
    h.resources.remove('disk-home');
    await h.measurer.pollDisks();
    h.resources.put(disk);
    expect(h.measurer.figure(disk), 'forgotten with its resource').toBeUndefined();
  });

  it('drops the figure of a volume whose reading hangs, starts no second reading of it meanwhile, and takes the late answer', async () => {
    let reads = 0;
    let answer: (stats: VolumeStats) => void = () => undefined;
    const h = setup({
      statfs: (path) => {
        reads += 1;
        return reads === 1 ? Promise.resolve({ bavail: 256 * 9000, bsize: 4096 }) : new Promise((resolve) => (answer = resolve));
      },
    });
    const disk = h.resources.disk('disk-home', 3072);
    await h.measurer.pollDisks();
    expect(h.measurer.figure(disk)?.value, 'the first reading').toBe(9000);
    const hanging = h.measurer.pollDisks();
    expect(DISK_READ_TIMEOUT_MS, 'two seconds').toBe(2000);
    await h.clock.advance(1999);
    expect(h.measurer.figure(disk)?.value, 'kept until the timeout').toBe(9000);
    await h.clock.advance(1);
    await hanging;
    expect(h.measurer.figure(disk), 'timed out: dropped').toBeUndefined();
    const next = h.measurer.pollDisks();
    expect(reads, 'the hanging reading is still the only one').toBe(2);
    answer({ bavail: 256 * 5000, bsize: 4096 });
    await next;
    expect(h.measurer.figure(disk)?.value, 'the late answer sets the figure').toBe(5000);
    void h.measurer.pollDisks();
    expect(reads, 'a new reading once the hanging one settled').toBe(3);
  });

  it('reads a folder once for every disk resource on it, and once at a time however many polls ask', async () => {
    const reads: string[] = [];
    let answer: (stats: VolumeStats) => void = () => undefined;
    const h = setup({
      statfs: (path) => {
        reads.push(path);
        return new Promise((resolve) => (answer = resolve));
      },
    });
    const home = h.resources.disk('disk-home', 3072);
    const scratch = h.resources.disk('scratch', 1024);
    const polls = [h.measurer.pollDisks(), h.measurer.pollDisks(), h.measurer.pollDisks()];
    answer({ bavail: 256 * 9000, bsize: 4096 });
    await Promise.all(polls);
    expect(reads, 'one reading of the shared folder').toEqual(['/home/u']);
    expect([h.measurer.figure(home)?.value, h.measurer.figure(scratch)?.value], 'both resources from it').toEqual([9000, 9000]);
    expect(h.clock.pending, 'no timer left').toBe(0);
  });

  it('has no figure for a disk resource moved to another folder until that folder is read', async () => {
    const h = setup();
    const disk = h.resources.disk('disk-home', 3072);
    h.setFree('/home/u', 9000);
    h.setFree('/data', 9000);
    await h.measurer.pollDisks();
    const moved = h.resources.put({ ...disk, measure: { source: 'disk', folder: '/data', floorMiB: 3072 } });
    expect(h.measurer.figure(moved), 'the old folder says nothing of the new one').toBeUndefined();
    await h.measurer.pollDisks();
    expect(h.measurer.figure(moved)?.value, 'read there').toBe(9000);
    expect(h.events.filter((event) => event.type === 'coord.figure_changed'), 'announced again for the new folder, with the same value').toHaveLength(2);
  });

  it('takes no answer of the old folder for a disk resource that moved while the reading hung', async () => {
    let answer: (stats: VolumeStats) => void = () => undefined;
    const h = setup({ statfs: () => new Promise((resolve) => (answer = resolve)) });
    const disk = h.resources.disk('disk-home', 3072);
    const poll = h.measurer.pollDisks();
    const moved = h.resources.put({ ...disk, measure: { source: 'disk', folder: '/data', floorMiB: 3072 } });
    answer({ bavail: 256 * 9000, bsize: 4096 });
    await poll;
    expect([h.measurer.figure(moved), h.events], 'no figure and no announcement').toEqual([undefined, []]);
  });

  it('has no figure for a resource whose measure source changed until the new source is read', async () => {
    const h = setup();
    const disk = h.resources.disk('scratch', 1024);
    h.setFree('/home/u', 9000);
    await h.measurer.pollDisks();
    const docker = h.resources.put({ ...disk, measure: { source: 'docker-disk', limitMiB: 80_000 } });
    expect(h.measurer.figure(docker), 'the free space is no Docker use').toBeUndefined();
    await h.measurer.pollDocker();
    expect(h.measurer.figure(docker)?.value, 'Docker read').toBe(dockerDiskMiB(DOCKER_DF));
    const none = h.resources.put({ ...disk, measure: { source: 'none' }, capacity: 3 });
    expect(h.measurer.figure(none), 'no measure, no figure').toBeUndefined();
    h.measurer.forgetStale();
    h.resources.put(docker);
    expect(h.measurer.figure(docker), 'dropped, not kept for a switch back').toBeUndefined();
  });

  it('returns at once from a poll after dispose, and returns the polls that wait for a hanging reading', async () => {
    let reads = 0;
    let runs = 0;
    const h = setup({
      statfs: () => {
        reads += 1;
        return new Promise(() => undefined);
      },
    });
    h.resources.disk('disk-home', 3072);
    h.resources.put(builtinDefinition('docker-disk', '/home/u', 0));
    h.setDocker(async () => {
      runs += 1;
      return DOCKER_DF;
    });
    const hanging = h.measurer.pollDisks();
    h.measurer.dispose();
    await hanging;
    await h.measurer.pollDisks();
    await h.measurer.pollDocker();
    expect([reads, runs], 'no reading and no Docker run after the dispose').toEqual([1, 0]);
  });

  it('stops a Docker run at dispose and changes no figure with a reading that comes in later', async () => {
    let signal: AbortSignal | undefined;
    let finish: (output: string) => void = () => undefined;
    const h = setup();
    h.resources.put(builtinDefinition('docker-disk', '/home/u', 0));
    const disk = h.resources.disk('disk-home', 3072);
    h.setFree('/home/u', 9000);
    h.setDocker((given) => {
      signal = given;
      return new Promise((resolve) => (finish = resolve));
    });
    const run = h.measurer.pollDocker();
    const read = h.measurer.pollDisks();
    h.measurer.dispose();
    expect(signal?.aborted, 'the run was told to stop').toBe(true);
    finish(DOCKER_DF);
    await Promise.all([run, read]);
    expect([h.events, h.measurer.figure(disk)], 'no event and no figure after the dispose').toEqual([[], undefined]);
  });

  it('runs docker system df only for a Docker resource, one run at a time, and drops the figure when Docker fails', async () => {
    let runs = 0;
    let finish: (output: string) => void = () => undefined;
    const h = setup();
    await h.measurer.pollDocker();
    h.setDocker(() => {
      runs += 1;
      return new Promise((resolve) => (finish = resolve));
    });
    await h.measurer.pollDocker();
    expect(runs, 'no Docker resource, no run').toBe(0);
    const docker = h.resources.put(builtinDefinition('docker-disk', '/home/u', 0));
    const first = h.measurer.pollDocker();
    void h.measurer.pollDocker();
    expect(runs, 'a second poll while the first runs starts nothing').toBe(1);
    finish(DOCKER_DF);
    await first;
    expect(h.measurer.figure(docker)?.value, 'the sum in MiB').toBe(dockerDiskMiB(DOCKER_DF));
    h.setDocker(() => Promise.reject(new Error('Cannot connect')));
    await h.measurer.pollDocker();
    expect(h.measurer.figure(docker), 'dropped').toBeUndefined();
  });

  it('reads the app-started count when asked and announces it when it changed', () => {
    const h = setup();
    h.setStarted(1);
    h.measurer.pollAppStarted();
    expect(h.events, 'no app-started resource, no event').toEqual([]);
    const agents = h.resources.appStarted('app-agents');
    h.setStarted(2);
    expect(h.measurer.figure(agents)?.value, 'the live count').toBe(2);
    h.measurer.pollAppStarted();
    h.measurer.pollAppStarted();
    h.setStarted(3);
    h.measurer.pollAppStarted();
    expect(h.events.map((event) => (event.type === 'coord.figure_changed' ? [event.resourceId, event.value] : undefined)), 'two changes').toEqual([
      ['app-agents', 2],
      ['app-agents', 3],
    ]);
  });
});
