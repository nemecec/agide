import { createHash } from 'node:crypto';
export const proposalDigest = (ids: readonly string[]): string => createHash('sha256').update(JSON.stringify(ids)).digest('hex');
export function sameProposalIds(expected: readonly string[], actual: readonly string[]): boolean {
  return JSON.stringify(expected) === JSON.stringify(actual);
}
