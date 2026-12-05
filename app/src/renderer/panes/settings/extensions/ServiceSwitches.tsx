import type { ServiceId } from '../../../../core/browser/types';
import { Hint } from '../../../ui/Hint';
import { Switch } from '../../../ui/Switch';
import { SERVICES } from './model';
import { ReloadNotice } from './ReloadNotice';

export interface ServiceSwitchesProps {
  readonly services: readonly ServiceId[];
  /** Services whose open tabs have not reloaded since a switch changed. */
  readonly reloadPending: readonly ServiceId[];
  readonly onToggle: (service: ServiceId, on: boolean) => void;
  readonly onReload: (service: ServiceId) => void;
  /** A change is being applied: the switches and the reload buttons wait, since the next list is built from the state after it. */
  readonly disabled: boolean;
}

/** One switch per service, all off until the user turns one on, and the notice that open tabs of a changed service need a reload. */
export function ServiceSwitches({ services, reloadPending, onToggle, onReload, disabled }: ServiceSwitchesProps) {
  return (
    <div className="extension-services" role="group" aria-label="Services">
      <h4>Run in</h4>
      <Hint>Off: the extension does not run in that service's pages.</Hint>
      <div className="extension-switches">
        {SERVICES.map(({ id, label }) => (
          <Switch key={id} checked={services.includes(id)} onCheckedChange={(on) => onToggle(id, on)} label={label} disabled={disabled} data-testid={`extension-service-${id}`} />
        ))}
      </div>
      {reloadPending.map((service) => (
        <ReloadNotice key={service} service={service} onReload={onReload} disabled={disabled} />
      ))}
    </div>
  );
}
