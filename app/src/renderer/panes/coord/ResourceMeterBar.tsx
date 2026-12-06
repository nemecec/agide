import { useId } from 'react';
import type { ResourceMeter } from './coordModel';

const WIDTH = 100;
const HEIGHT = 6;

/**
 * The meter of a counted resource in the form of the swarm's budget bar: the used part solid, the reserved part as an outline, and
 * the floor hatched at the right end with a tick where it starts. A figure that is out of date dims the parts and dashes the track.
 * The words that follow the bar say the same, with the level and the age, so nothing rests on colour. Without a bar the words stand
 * alone.
 */
export function ResourceMeterBar({ meter, 'data-testid': testId }: { readonly meter: ResourceMeter; readonly 'data-testid'?: string }) {
  const hatch = `coord-floor-${useId().replace(/:/g, '')}`;
  const used = meter.used * WIDTH;
  const reserved = Math.min(meter.reserved * WIDTH, WIDTH - used);
  const floor = meter.floor * WIDTH;
  return (
    <span className="coord-meter" data-level={meter.level} data-stale={meter.stale || undefined} data-testid={testId}>
      {meter.bar ? (
        <svg className="coord-meter-bar" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true" data-testid="coord-meter-bar">
          <defs>
            <pattern id={hatch} patternUnits="userSpaceOnUse" width="3" height={HEIGHT}>
              <line className="coord-meter-hatch" x1="0" y1={HEIGHT} x2="3" y2="0" />
            </pattern>
          </defs>
          <rect className="coord-meter-track" x="0" y="0" width={WIDTH} height={HEIGHT} rx="2" />
          <rect className="coord-meter-used" x="0" y="0" width={used} height={HEIGHT} rx="2" />
          <rect className="coord-meter-reserved" x={used} y="0.5" width={reserved} height={HEIGHT - 1} />
          {floor > 0 ? (
            <>
              <rect className="coord-meter-floor" x={WIDTH - floor} y="0" width={floor} height={HEIGHT} fill={`url(#${hatch})`} data-testid="coord-meter-floor" />
              <line className="coord-meter-floor-tick" x1={WIDTH - floor} y1="0" x2={WIDTH - floor} y2={HEIGHT} />
            </>
          ) : null}
        </svg>
      ) : null}
      <span className="coord-meter-label">{meter.label}</span>
    </span>
  );
}
