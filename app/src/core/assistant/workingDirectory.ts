import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ensureDir } from '../profile/fsio';
import type { AssistantBlocked } from './types';

export function assistantWorkingDirectory(profileId: string, home: string): string {
  return join(home, '.agide-assistant', profileId);
}
export interface DirectoryPorts {
  readonly home: string;
  insideAppData(path: string): boolean;
  writableByOthers(path: string): { readonly paths: readonly string[]; readonly command?: string };
  log(message: string, error?: unknown): void;
}
export function prepareWorkingDirectory(directory: string, ports: DirectoryPorts): AssistantBlocked | undefined {
  const forms = new Set([resolve(directory)]);
  try {
    for (const path of [dirname(directory), directory]) {
      try {
        if (lstatSync(path).isSymbolicLink()) return { reason: 'directory_files', paths: [path] };
      } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
    }
    let ancestor = resolve(directory);
    const tail: string[] = [];
    for (;;) {
      try { forms.add(join(realpathSync(ancestor), ...tail)); break; }
      catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
        tail.unshift(basename(ancestor));
        ancestor = dirname(ancestor);
      }
    }
    if ([...forms].some((path) => ports.insideAppData(path))) {
      ports.log('The assistant working directory is inside app data');
      return { reason: 'launch_failed' };
    }
    ensureDir(directory);
    const entries = readdirSync(directory).sort().slice(0, 10);
    if (entries.length) return { reason: 'directory_files', paths: entries.map((name) => join(directory, name)) };
    // 0054 section 11 P4: the terminal part is open, so parent instructions refuse a start.
    const paths: string[] = [];
    const homes = new Set([resolve(ports.home)]);
    try { homes.add(realpathSync(ports.home)); } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
    for (const form of forms) {
      let parent = dirname(form);
      for (;;) {
        for (const name of ['CLAUDE.md', 'CLAUDE.local.md']) {
          const path = join(parent, name);
          try {
            lstatSync(path);
            paths.push(path);
          } catch (error) {
            if ((error as { code?: string }).code !== 'ENOENT') throw error;
          }
        }
        if (!homes.has(parent)) {
          for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'rules']) {
            const path = join(parent, '.claude', name);
            try {
              if (name === 'rules') { if (readdirSync(path).length) paths.push(path); }
              else { lstatSync(path); paths.push(path); }
            } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
          }
        }
        if (dirname(parent) === parent) break;
        parent = dirname(parent);
      }
    }
    if (paths.length) return { reason: 'parent_claude_md', paths: [...new Set(paths)] };
  } catch (error) {
    ports.log('Cannot prepare the assistant working directory', error);
    return { reason: 'launch_failed' };
  }
  // 0054 section 4: a local agent can write between this check and the start.
  try {
    for (const form of forms) {
      const result = ports.writableByOthers(form);
      if (result.paths.length) return { reason: 'directory_writable', ...result };
    }
  } catch (error) {
    ports.log('Cannot check writers of the assistant working directory', error);
    return { reason: 'launch_failed' };
  }
  return undefined;
}
