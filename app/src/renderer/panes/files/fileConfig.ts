import { fileRootSchema } from '../../../core/files/schemas';
import type { FileRootRef } from '../../../core/files/types';

/** The config of an `agide/file` pane (0047 section 5.1): a root by reference and a path relative to it. */
export interface FilePaneConfig {
  readonly root?: FileRootRef;
  readonly path?: string;
}

/** Reads the config of the pane; a root or a path that is not valid is left out, and the pane shows its empty state. */
export function readFilePaneConfig(config: Readonly<Record<string, unknown>>): FilePaneConfig {
  const root = fileRootSchema.safeParse(config['root']);
  const path = typeof config['path'] === 'string' && config['path'].length > 0 && config['path'].length <= 4_096 ? config['path'] : undefined;
  return { ...(root.success ? { root: root.data } : {}), ...(path === undefined ? {} : { path }) };
}
