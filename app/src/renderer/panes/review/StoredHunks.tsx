import type { Hunk, StoredFinding } from '../../../core/review/schemas';
import { FindingView } from './FindingView';
import { HunkHeaderZone } from './HunkHeaderZone';
import { plainText } from './plainText';

export interface StoredHunksProps {
  readonly hunks: readonly Hunk[];
  readonly seen: ReadonlySet<string>;
  readonly findings: readonly StoredFinding[];
  readonly interactive: boolean;
  onMarkSeen(hunk: Hunk): void;
}

/**
 * The hunks as the capture stored them, as text: what the diff view falls back to when the whole texts of a file cannot be read, so
 * the changes can still be read and marked seen. Line threads need the editor and are not offered here.
 */
export function StoredHunks({ hunks, seen, findings, interactive, onMarkSeen }: StoredHunksProps) {
  return (
    <div className="review-stored-hunks" data-testid="review-stored-hunks">
      {hunks.map((hunk) => (
        <section key={hunk.hunkHash} className="review-stored-hunk" data-testid="review-stored-hunk" data-hunk={hunk.idx}>
          <HunkHeaderZone hunk={hunk} seen={seen.has(hunk.hunkHash)} findingCount={findings.filter((finding) => finding.hunkHash === hunk.hunkHash).length} interactive={interactive} onMarkSeen={() => onMarkSeen(hunk)} />
          <pre className="review-stored-body" tabIndex={0} aria-label={`Lines of hunk ${String(hunk.idx + 1)}`}>
            {plainText(hunk.body, { multiline: true })}
          </pre>
          {findings
            .filter((finding) => finding.hunkHash === hunk.hunkHash)
            .map((finding) => (
              <FindingView key={finding.idx} finding={finding} />
            ))}
        </section>
      ))}
    </div>
  );
}
