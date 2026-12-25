import type { ClaudeFs } from '../../claudefs/types';
import type { DirectoryRule } from '../directoryRule';
import type { ImportLog } from '../types';

export interface SourceHandlerDeps {
  fs: ClaudeFs;
  home: string;
  importsDir: string;
  profileFolders: () => readonly { profileId: string; path: string }[];
  profileOfFolder?: (realFolder: string) => string | undefined;
  chooseDirectory: () => Promise<string | undefined>;
  importedIds: ImportLog['importedIds'];
  /** The facts of a target profile that a preview compares with, from one read of its settings. */
  target: (profileId: string) => { loginEmail: string | undefined; refusesDirectory: DirectoryRule };
  profileId: string;
  ownFolder: () => string | undefined;
  sessionMembership: (profileId: string) => (sessionId: string) => boolean;
}
