import { useEffect } from 'react';
import { callCommand } from '../notes/commandCall';

/** The profile settings section of the resource definitions. This stub asks for the resource list once and shows nothing. */
export function ResourcesSection() {
  useEffect(() => {
    void callCommand('resource_list');
  }, []);
  return null;
}
