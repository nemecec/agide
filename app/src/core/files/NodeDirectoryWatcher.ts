import { watch } from 'node:fs';
import type { DirectoryWatch, DirectoryWatcher } from './FileWatches';

/**
 * `fs.watch` on one directory, non-recursive and not keeping the process alive. A directory that disappears ends its own watch:
 * the watch reports an error, which closes it.
 */
export class NodeDirectoryWatcher implements DirectoryWatcher {
  watch(directory: string, listener: (name: string | null) => void): DirectoryWatch {
    const watcher = watch(directory, { persistent: false }, (_type, name) => listener(name === null ? null : name.toString()));
    watcher.on('error', () => watcher.close());
    return { close: () => watcher.close() };
  }
}
