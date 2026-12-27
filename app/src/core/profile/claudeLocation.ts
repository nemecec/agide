import { join } from 'node:path';
import { containerClaudeDir } from '../session/profileLaunch';
import type { ClaudeConfigDirOf, ReadClaudeLocation } from '../import/types';
import { MAX_FILE_BYTES } from './FileProfileStore';
import { readOwnRegularFile } from './fsio';
import { profilePaths } from './paths';
import { parseSettings, recoverSettings } from './recoverSettings';
import { defaultSettings, profileIdSchema } from './schemas';

export const readClaudeLocation: ReadClaudeLocation = (root, id) => {
  if (!profileIdSchema.safeParse(id).success) return { ok: false, reason: 'invalid' };
  const text = readOwnRegularFile(profilePaths(root, id).settings, { maxBytes: MAX_FILE_BYTES, reportInvalidEncoding: true });
  if (text === undefined) return { ok: false, reason: 'unreadable' };
  if (text === null) return { ok: false, reason: 'invalid' };
  try {
    const { claudeConfig, isolation } = recoverSettings(parseSettings(text), defaultSettings({ isDefaultProfile: false, claudeConfigDir: profilePaths(root, id).claude }), () => undefined);
    return { ok: true, claudeConfig, provider: isolation.provider };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
};

export const claudeConfigDirOf: ClaudeConfigDirOf = ({ claudeConfig, provider }, paths) => {
  switch (provider) {
    case 'local':
    case 'srt':
    case 'fake':
      return claudeConfig.mode === 'directory' ? claudeConfig.path : join(paths.home, '.claude');
    case 'container':
      return containerClaudeDir(paths.profileData);
    case 'openshell':
    case 'ssh':
      return undefined;
  }
};
