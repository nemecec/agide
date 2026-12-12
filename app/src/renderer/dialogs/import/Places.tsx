import { useEffect, useState } from 'react';
import type { ImportPlace } from '../../../core/import/types';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { command, messageOf } from './commands';
import { displayText } from './model';
import { useMounted } from './useMounted';
import { PageOf } from './PageOf';

export function Places({ changed, fail }: { changed: () => void; fail: (message: string) => void }) {
  const mounted = useMounted();
  const [places, setPlaces] = useState<ImportPlace[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void command('import_places_get', {}).then(result => { if (active) setPlaces(result.places); })
      .catch(error => { if (active) fail(messageOf(error)); });
    return () => { active = false; };
  }, [fail]);
  async function edit(action: () => Promise<object>) {
    setBusy(true);
    try {
      const result = await action();
      if ('cancelled' in result && result.cancelled === true) return;
      changed();
      if (!mounted.current) return;
      const updated = await command('import_places_get', {});
      if (mounted.current) setPlaces(updated.places);
    } catch (error) { if (mounted.current) fail(messageOf(error)); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <fieldset disabled={busy}><legend>Places</legend>
    <PageOf items={places} label="places">{place => <div key={place.placeId} className="import-line">
      <Checkbox checked={place.enabled} label={displayText(place.path)} description={place.origin + ' · ' + place.kind}
        onCheckedChange={enabled => void edit(() => command('import_place_set', { placeId: place.placeId, enabled }))} />
      <Button size="sm" onClick={() => void edit(() => command('import_place_remove', { placeId: place.placeId }))}>Remove</Button>
    </div>}</PageOf>
    <Button onClick={() => void edit(() => command('import_place_add', {}))}>Add folder…</Button>
  </fieldset>;
}
