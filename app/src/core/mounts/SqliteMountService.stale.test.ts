import { openStore } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { InMemoryMountFs } from './InMemoryMountFs';
import { InMemoryMountService } from './InMemoryMountService';
import { SqliteMountService } from './SqliteMountService';
import { describeMountRootRaces } from './mountServiceContract';

for (const Service of [InMemoryMountService, SqliteMountService]) {
  describeMountRootRaces(Service.name, () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
    const fs = new InMemoryMountFs();
    const service = new Service({ db, tree, fs, settings: () => DEFAULT_NOTES_SETTINGS.mounts, layout: () => ({ home: '/home', protectedPaths: [], fileNoteDirs: [] }) });
    return { service, fs, folderId: folder.id, close: () => { service.dispose(); db.close(); } };
  });
}
