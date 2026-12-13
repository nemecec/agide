import { lstatSync } from 'node:fs';
import { checkTranscriptParent } from '../usage/readAppended';

/** The scanner opens and verifies the file before reading any bytes. */
export function inspectTranscript(path: string, anchor: string) {
  try {
    const root = lstatSync(anchor, { throwIfNoEntry: false });
    if (!root) return 'missing';
    if (!root.isDirectory()) return 'refused';
    const parent = checkTranscriptParent(path, anchor);
    if (parent) return parent === 'missing' ? 'missing' : 'refused';
    const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    if (!stat) return 'missing';
    if (stat.isFile() && Number(stat.uid) === process.getuid?.() && stat.nlink === 1n) {
      return { stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'), size: Number(stat.size) };
    }
    return 'refused';
  } catch { return 'refused'; }
}
