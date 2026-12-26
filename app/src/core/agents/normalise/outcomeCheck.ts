import { readTranscriptFile } from '../transcriptFiles';
import type { AgentOutcome } from '../types';
import { isApiErrorLine, isInterruptLine } from './transcriptAdapter';

const TAIL_BYTES = 64 * 1024;

/** The last lines of a file, at most 64 KiB from the end; undefined when the file cannot be read. */
export function readTailLines(path: string, maxBytes = TAIL_BYTES, roots?: readonly string[]): string[] | undefined {
  const read = readTranscriptFile(path, maxBytes, true, roots);
  if (!read) return undefined;
  const lines = read.bytes.toString('utf8').split('\n').filter(line => line.trim() !== '');
  return read.size > maxBytes ? lines.slice(1) : lines;
}

/**
 * After `SubagentStop` the PTY path cannot tell a failed or stopped agent from a finished one, so it looks at
 * the end of the agent transcript (0027 section 1). Only the interrupt line and an API error line are
 * recognised; every other end stays `completed`.
 */
export function outcomeFromTail(lines: readonly string[] | undefined): AgentOutcome {
  const last = lines?.at(-1);
  if (last === undefined) return 'completed';
  if (isInterruptLine(last)) return 'stopped';
  if (isApiErrorLine(last)) return 'failed';
  return 'completed';
}
