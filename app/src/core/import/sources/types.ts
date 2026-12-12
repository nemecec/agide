import type { ClaudeFs } from '../../claudefs/types';
import type { ProviderId } from '../../profile/types';
import type { ImportLog } from '../types';

export interface SourceHandlerDeps {
  fs: ClaudeFs;
  home: string;
  importsDir: string;
  profileFolders: () => readonly { profileId: string; path: string }[];
  profileOfFolder?: (realFolder: string) => string | undefined;
  chooseDirectory: () => Promise<string | undefined>;
  importedIds: ImportLog['importedIds'];
  targetLogin: (profileId: string) => string | undefined;
  providerOf: (profileId: string) => ProviderId | undefined;
  profileId: string;
  ownFolder: () => string | undefined;
  sessionMembership: (profileId: string) => (sessionId: string) => boolean;
}
