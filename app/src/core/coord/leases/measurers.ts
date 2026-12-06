import type { CoordClock, CoordEvent, Measurer, ResourceDefinition, ResourceFigure, ResourceId, ResourceSource } from '../types';

const MIB = 1024 * 1024;

type Measure = ResourceDefinition['measure'];

/** What `statfs` gives for a volume: the blocks free to an unprivileged process and the block size. */
export interface VolumeStats {
  readonly bavail: number | bigint;
  readonly bsize: number | bigint;
}

/** The free space of a volume in whole MiB, as an unprivileged process may use it. */
export function freeMiB(stats: VolumeStats): number {
  return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / MIB);
}

const UNITS: Readonly<Record<string, number>> = {
  B: 1,
  kB: 1e3,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  PB: 1e15,
  KiB: 1024,
  MiB: MIB,
  GiB: 1024 * MIB,
  TiB: 1024 * 1024 * MIB,
};

/** A size as `docker system df` prints it ("17.7GB", "512MB", "0B", "1.2kB"): bytes, or `undefined` for text it does not know. */
export function parseDockerSize(text: string): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kKMGTP]?i?B)\s*$/.exec(text);
  const factor = match === null ? undefined : UNITS[String(match[2])];
  return match === null || factor === undefined ? undefined : Number(match[1]) * factor;
}

/**
 * Docker's disk use in whole MiB from `docker system df --format '{{json .}}'`: one JSON line per type (images, containers, local
 * volumes, build cache), whose `Size` fields add up. `undefined` when no line carries a size it can read.
 */
export function dockerDiskMiB(output: string): number | undefined {
  let bytes = 0;
  let read = false;
  for (const line of output.split('\n')) {
    if (line.trim() === '') continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const size = typeof row === 'object' && row !== null ? (row as { Size?: unknown }).Size : undefined;
    const value = typeof size === 'string' ? parseDockerSize(size) : undefined;
    if (value === undefined) continue;
    bytes += value;
    read = true;
  }
  return read ? Math.round(bytes / MIB) : undefined;
}

/** How long a disk reading may take before the figure is dropped; a network volume that does not answer can hang `statfs`. */
export const DISK_READ_TIMEOUT_MS = 2000;

/** What the measurer reads from the machine; the tests give fakes. */
export interface MeasureIo {
  statfs(path: string): Promise<VolumeStats>;
  /** The output of `docker system df --format '{{json .}}'`; rejects when Docker cannot answer or the signal aborts. */
  dockerDf(signal: AbortSignal): Promise<string>;
  /** The live app-started processes the agents module counts. */
  appStarted(): number;
}

/**
 * The figures of the measured resources (0050 section 5.2): the free space of the volume of each disk resource by `statfs`, Docker's
 * disk use by `docker system df`, and the count of app-started sessions, read when asked. The polls are the sweep's; each figure
 * that changed is announced once per poll. A reading that fails drops the figure, so the lease service holds the requests for
 * the resource back until a reading works again.
 */
export class CoordMeasurer implements Measurer {
  /**
   * Each figure with the measure it was read by: the source and, for a disk, the folder. A resource whose measure changed has no
   * figure until it is read by the new one.
   */
  private readonly figures = new Map<ResourceId, { readonly figure: ResourceFigure; readonly source: Measure['source']; readonly folder?: string }>();
  /**
   * One `statfs` per folder at a time, with the polls that wait for it. A reading that hangs stays here until it settles, and no
   * second one starts.
   */
  private readonly reading = new Map<string, Set<() => void>>();
  private readonly stopped = new AbortController();
  private dockerRunning = false;
  private lastAppStarted: number | undefined;

  constructor(
    private readonly deps: {
      readonly clock: CoordClock;
      readonly resources: ResourceSource;
      readonly io: MeasureIo;
      readonly emit: (event: CoordEvent) => void;
      readonly diskTimeoutMs?: number;
    },
  ) {}

  figure(resource: ResourceDefinition): ResourceFigure | undefined {
    if (resource.measure.source === 'app-started') return { value: this.deps.io.appStarted(), at: this.deps.clock.now().toISOString() };
    const stored = this.figures.get(resource.id);
    return stored !== undefined && sameMeasure(stored, resource.measure) ? stored.figure : undefined;
  }

  /**
   * Reads the volume of each folder of the disk resources off the main thread. A reading that fails, or takes longer than the
   * timeout, drops the figures of the folder; a late answer sets them when it comes. Resolves when the readings of this poll are in
   * or timed out.
   */
  async pollDisks(): Promise<void> {
    if (this.stopped.signal.aborted) return;
    const folders = new Set(this.measured('disk').map((definition) => definition.measure.folder));
    await Promise.all([...folders].map((folder) => this.readDisk(folder)));
    this.forgetStale();
  }

  /** Runs `docker system df` once for the Docker resources, unless a run is still going; about 1.4 to 2.9 s. */
  async pollDocker(): Promise<void> {
    const docker = this.measured('docker-disk');
    if (docker.length === 0 || this.dockerRunning || this.stopped.signal.aborted) return;
    this.dockerRunning = true;
    let value: number | undefined;
    try {
      value = dockerDiskMiB(await this.deps.io.dockerDf(this.stopped.signal));
    } catch {
      value = undefined;
    } finally {
      this.dockerRunning = false;
    }
    for (const definition of this.measured('docker-disk')) this.record(definition.id, value, { source: 'docker-disk' });
  }

  /** Announces the app-started count when it changed. */
  pollAppStarted(): void {
    const definitions = this.measured('app-started');
    if (definitions.length === 0) return;
    const value = this.deps.io.appStarted();
    if (value === this.lastAppStarted) return;
    this.lastAppStarted = value;
    const at = this.deps.clock.now().toISOString();
    for (const definition of definitions) this.deps.emit({ type: 'coord.figure_changed', resourceId: definition.id, value, at });
  }

  /** App quit: a Docker run in progress is stopped, the polls waiting for a disk reading return, and no reading that comes in later changes a figure. */
  dispose(): void {
    this.stopped.abort();
    for (const waiters of this.reading.values()) for (const done of [...waiters]) done();
  }

  private readDisk(folder: string): Promise<void> {
    return new Promise((resolve) => {
      let waiters = this.reading.get(folder);
      if (waiters === undefined) {
        const started = new Set<() => void>();
        waiters = started;
        this.reading.set(folder, started);
        void this.deps.io
          .statfs(folder)
          .then(freeMiB, () => undefined)
          .then((value) => {
            this.reading.delete(folder);
            this.recordFolder(folder, value);
            for (const done of [...started]) done();
          });
      }
      const own = waiters;
      const done = (): void => {
        cancel();
        own.delete(done);
        resolve();
      };
      const cancel = this.deps.clock.setTimer(this.deps.diskTimeoutMs ?? DISK_READ_TIMEOUT_MS, () => {
        this.recordFolder(folder, undefined);
        done();
      });
      own.add(done);
    });
  }

  /** Records a reading for each disk resource now defined on the folder. */
  private recordFolder(folder: string, value: number | undefined): void {
    for (const definition of this.measured('disk')) {
      if (definition.measure.folder === folder) this.record(definition.id, value, { source: 'disk', folder });
    }
  }

  private measured<S extends Measure['source']>(source: S): (ResourceDefinition & { readonly measure: Extract<Measure, { readonly source: S }> })[] {
    return this.deps.resources.list().filter((definition): definition is ResourceDefinition & { readonly measure: Extract<Measure, { readonly source: S }> } => definition.measure.source === source);
  }

  private record(resourceId: ResourceId, value: number | undefined, measure: { readonly source: Measure['source']; readonly folder?: string }): void {
    if (this.stopped.signal.aborted) return;
    const stored = this.figures.get(resourceId);
    const before = stored !== undefined && stored.source === measure.source && stored.folder === measure.folder ? stored.figure : undefined;
    if (value === undefined) {
      this.figures.delete(resourceId);
      return;
    }
    const figure = { value, at: this.deps.clock.now().toISOString() };
    this.figures.set(resourceId, { figure, ...measure });
    if (before?.value !== value) this.deps.emit({ type: 'coord.figure_changed', resourceId, value, at: figure.at });
  }

  /** Drops the figures of resources that are gone or no longer measured the way the figure was read. */
  forgetStale(): void {
    for (const [id, stored] of [...this.figures]) {
      const definition = this.deps.resources.list().find((candidate) => candidate.id === id);
      if (definition === undefined || !sameMeasure(stored, definition.measure)) this.figures.delete(id);
    }
  }
}

function sameMeasure(stored: { readonly source: Measure['source']; readonly folder?: string }, measure: Measure): boolean {
  if (stored.source !== measure.source) return false;
  return measure.source !== 'disk' || stored.folder === measure.folder;
}
