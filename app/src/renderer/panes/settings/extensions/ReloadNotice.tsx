import type { ServiceId } from '../../../../core/browser/types';
import { Button } from '../../../ui/Button';
import { EXTENSION_ICONS } from '../../../ui/icons';
import { Notice } from '../../../ui/Notice';
import { serviceLabel } from './model';

export interface ReloadNoticeProps {
  readonly service: ServiceId;
  readonly onReload: (service: ServiceId) => void;
  /** A change of the extension is being applied. */
  readonly disabled: boolean;
}

/** Says that open tabs of a service get a changed extension only when they reload, and reloads them on request. */
export function ReloadNotice({ service, onReload, disabled }: ReloadNoticeProps) {
  return (
    <Notice tone="info" data-testid={`extension-reload-${service}`}>
      Open tabs of {serviceLabel(service)} get the change when they reload.{' '}
      <Button size="sm" icon={EXTENSION_ICONS['reload-tabs'].icon} onClick={() => onReload(service)} disabled={disabled}>
        Reload them
      </Button>
    </Notice>
  );
}
