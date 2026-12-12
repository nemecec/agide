import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { REGISTRY_MAX_BYTES } from '../../profile/schemas';
import type { ImportPlace, ImportPlacesStore } from '../types';
import { placeKind } from './discovery';
import type { SourceHandlerDeps } from './types';

const userPlace = z.strictObject({
  placeId: z.string().uuid(), path: z.string().min(1).max(4096).refine(isAbsolute),
  kind: z.enum(['folder', 'parent']), origin: z.literal('user'), enabled: z.boolean(),
});
const fileSchema = z.strictObject({
  overrides: z.record(z.string().regex(/^(default:(claude|swap)|profile:[a-zA-Z0-9_-]+)$/),
    z.strictObject({ enabled: z.boolean().optional(), removed: z.literal(true).optional() })),
  users: z.array(userPlace),
});
type Saved = z.infer<typeof fileSchema>;

export function createImportPlacesStore(deps: Pick<SourceHandlerDeps, 'fs' | 'home' | 'importsDir' | 'profileFolders'>): ImportPlacesStore {
  const { fs, home, importsDir } = deps;
  const directory = () => join(fs.realpath(dirname(importsDir)) ?? dirname(importsDir), basename(importsDir));
  function load(): Saved {
    const path = join(directory(), 'places.json');
    const json = fs.readJsonObjectNoFollow(path, REGISTRY_MAX_BYTES);
    const parsed = json.kind === 'ok' && fileSchema.safeParse(json.value);
    return parsed && parsed.success ? parsed.data : { overrides: {}, users: [] };
  }
  function save(saved: Saved): void {
    const data = Buffer.from(JSON.stringify(saved));
    if (data.length > REGISTRY_MAX_BYTES) throw new Error('The places list is full.');
    try {
      const dir = directory();
      fs.ensureDir(dir);
      fs.writeReplace(join(dir, 'places.json'), data, 0o600);
    } catch {
      throw new Error('Cannot save import places.');
    }
  }
  function all(saved: Saved): ImportPlace[] {
    const fixed: ImportPlace[] = [
      { placeId: 'default:claude', path: join(home, '.claude'), kind: 'folder', origin: 'default', enabled: true },
      { placeId: 'default:swap', path: join(home, '.claude-swap-backup'), kind: 'parent', origin: 'default', enabled: true },
      ...deps.profileFolders().map(p => ({ placeId: 'profile:' + p.profileId, path: p.path, kind: 'folder', origin: 'profile', enabled: true } as const)),
    ];
    return [...fixed.map(p => {
      const flags = saved.overrides[p.placeId];
      return { ...p, enabled: flags?.enabled ?? true, ...(flags?.removed && { removed: true as const }) };
    }), ...saved.users];
  }
  return {
    list: () => all(load()).filter(p => !p.removed),
    add(path) {
      if (!isAbsolute(path) || path.length > 4096) throw new Error('Invalid import place.');
      const saved = load();
      const canonical = (p: string) => fs.realpath(p) ?? resolve(p);
      const real = canonical(path);
      const matches = all(saved).filter(p => canonical(p.path) === real);
      const existing = matches.find(p => p.removed) ?? matches[0];
      if (existing) {
        if (existing.origin === 'user') saved.users = saved.users.map(p => p.placeId === existing.placeId ? { ...p, enabled: true } : p);
        else delete saved.overrides[existing.placeId];
        save(saved);
        return all(saved).find(p => p.placeId === existing.placeId)!;
      }
      const place = { placeId: randomUUID(), path, kind: placeKind(fs, path), origin: 'user', enabled: true } as const;
      saved.users.push(place);
      save(saved);
      return place;
    },
    remove(id) {
      const saved = load();
      const place = all(saved).find(p => p.placeId === id && !p.removed);
      if (!place) return;
      if (place.origin === 'user') saved.users = saved.users.filter(p => p.placeId !== id);
      else saved.overrides[id] = { removed: true };
      save(saved);
    },
    setEnabled(id, enabled) {
      const saved = load();
      const place = all(saved).find(p => p.placeId === id && !p.removed);
      if (!place) throw new Error('Unknown import place.');
      if (place.origin === 'user') saved.users = saved.users.map(p => p.placeId === id ? { ...p, enabled } : p);
      else if (enabled) delete saved.overrides[id];
      else saved.overrides[id] = { enabled };
      save(saved);
    },
  };
}
