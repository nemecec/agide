import type { Mount, MountEntry } from '../../../core/mounts/types';
import { NOTE_BODY_MAX } from '../../../core/notes/types';
import { callCommand, unwrap, unwrapList, type Outcome } from '../notes/commandCall';

/** The mount commands as the views use them; answers are read as the note commands' are (`unwrap` accepts a wrapped value). */

const malformed = (what: string): Outcome<never> => ({ ok: false, code: 'failed', message: `The app answered with something unexpected for ${what}.` });

export async function getMount(mountId: string): Promise<Outcome<Mount>> {
  const result = await callCommand('mount_get', { mountId });
  if (!result.ok) return result;
  const mount = unwrap<Mount>(result.value, 'mount');
  return mount?.id === undefined ? malformed('the mount') : { ok: true, value: mount };
}

export interface Listing {
  readonly entries: readonly MountEntry[];
  readonly truncated: boolean;
}

export async function listDirectory(mountId: string, path: string): Promise<Outcome<Listing>> {
  const result = await callCommand('mount_list_dir', { mountId, path });
  if (!result.ok) return result;
  const value = result.value as { truncated?: unknown } | undefined;
  return { ok: true, value: { entries: unwrapList<MountEntry>(result.value, 'entries'), truncated: value?.truncated === true } };
}

export interface MountedText {
  readonly text: string;
  readonly sha256: string;
}

/** The whole text of a mounted file; the user's read is not cut, and a file the guard refuses answers with its reason. */
export async function readMounted(mountId: string, path: string): Promise<Outcome<MountedText>> {
  const result = await callCommand('mount_read', { mountId, path, maxChars: NOTE_BODY_MAX });
  if (!result.ok) return result;
  const file = result.value as { text?: unknown; sha256?: unknown; truncated?: unknown } | undefined;
  if (typeof file?.text !== 'string' || typeof file.sha256 !== 'string') return malformed('the file');
  if (file.truncated === true) return { ok: false, code: 'refused', message: 'The file is longer than the editor opens.', reason: 'too_large' };
  return { ok: true, value: { text: file.text, sha256: file.sha256 } };
}

export async function writeMounted(mountId: string, path: string, text: string, expectedSha256: string): Promise<Outcome<{ sha256: string }>> {
  const result = await callCommand('mount_write_file', { mountId, path, text, expectedSha256 });
  if (!result.ok) return result;
  const written = result.value as { sha256?: unknown } | undefined;
  return typeof written?.sha256 === 'string' ? { ok: true, value: { sha256: written.sha256 } } : malformed('the save');
}
