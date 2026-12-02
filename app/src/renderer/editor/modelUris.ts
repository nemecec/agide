import type { FileRootRef } from '../../core/files/types';

/**
 * Model URIs (0047 section 5.2). They name a place in the app and never a path of the user's disk: a review side by changeset,
 * side and file index, a file by its root reference and relative path, a note and a proposal by id. Two editors that open one
 * URI share one model.
 */

/** A part of a URI path; a part made of dots is encoded too, so no URI normalisation can fold `..` into its parent. */
const encode = (part: string): string => (/^\.+$/u.test(part) ? part.replaceAll('.', '%2E') : encodeURIComponent(part));

export const reviewModelUri = (changesetId: string, side: 'old' | 'new', fileIdx: number): string => `agide-review:/${encode(changesetId)}/${side}/${String(fileIdx)}`;

export const fileModelUri = (root: FileRootRef, path: string): string => {
  const place = root.kind === 'mount' ? `mount/${encode(root.mountId)}` : `worktree/${encode(root.swarmId)}/${encode(root.agent)}`;
  return `agide-file:/${place}/${path.split('/').map(encode).join('/')}`;
};

export const noteModelUri = (noteId: string): string => `agide-note:/${encode(noteId)}`;

export const proposalModelUri = (proposalId: string): string => `agide-proposal:/${encode(proposalId)}`;

export const MODEL_URI_SCHEMES = ['agide-review', 'agide-file', 'agide-note', 'agide-proposal'] as const;
