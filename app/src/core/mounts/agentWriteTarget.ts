import { mountPathSegments } from './pathRules';
import type { MountFs, MountPath, MountRoot, Refusal } from './types';

export type AgentWriteTarget = { readonly ok: true; readonly before: string; readonly sha256: string | null } | { readonly ok: false; readonly reason: Refusal };

/**
 * What an agent's write meets before the guard writes: the file as an agent reads it (a second hard link is refused), or for
 * a path where nothing is, the rule for a new file: the parent resolves inside the mount to a directory, and no link stands
 * at the name. A refusal here never becomes a request. Both mount services use it, so they answer alike.
 */
export async function agentWriteTarget(fs: MountFs, root: MountRoot, path: MountPath, maxFileBytes: number): Promise<AgentWriteTarget> {
  const read = await fs.readText(root, path, maxFileBytes, { agent: true });
  if (read.ok) return { ok: true, before: read.text, sha256: read.sha256 };
  if (read.reason !== 'missing') return { ok: false, reason: read.reason };
  // `readText` answered `missing`, so the path parses and names something below the root.
  const segments = (mountPathSegments(path) as Extract<ReturnType<typeof mountPathSegments>, { ok: true }>).segments;
  const name = segments.at(-1) as string;
  // The listing of the parent resolves it inside the mount and requires a directory, as the guard's write does.
  const listed = await fs.list(root, segments.slice(0, -1).join('/'));
  if (!listed.ok) return { ok: false, reason: listed.reason };
  // A link that dangles or loops stands at the name; on a volume that ignores case a link of another case stands there too.
  const folded = name.normalize('NFC').toLowerCase();
  if (listed.entries.some((entry) => entry.type === 'link' && entry.name.normalize('NFC').toLowerCase() === folded)) return { ok: false, reason: 'missing' };
  return { ok: true, before: '', sha256: null };
}
