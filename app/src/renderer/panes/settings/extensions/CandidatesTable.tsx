import { VisuallyHidden } from 'radix-ui';
import type { ImportCandidate } from '../../../../core/browser/extensions/types';
import { catalogEntry } from '../../../../core/browser/extensions/catalog';
import { Button } from '../../../ui/Button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../ui/Table';
import { dateText, profileLabel } from './model';
import type { ImportTarget } from './useImportFlow';

export interface CandidatesTableProps {
  readonly candidates: readonly ImportCandidate[];
  readonly onImport: (target: ImportTarget) => void;
}

/** What the scan of the Chrome profiles found, the newest first as the scan gives it, each with an Import button. */
export function CandidatesTable({ candidates, onImport }: CandidatesTableProps) {
  return (
    <Table aria-label="Found in Chrome" data-testid="extensions-candidates">
      <TableHead>
        <TableRow>
          <TableHeader>Extension</TableHeader>
          <TableHeader>Chrome profile</TableHeader>
          <TableHeader>Version</TableHeader>
          <TableHeader>Written by Chrome</TableHeader>
          <TableHeader>
            <VisuallyHidden.Root>Action</VisuallyHidden.Root>
          </TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {candidates.map((candidate, index) => {
          const profile = profileLabel(candidate.profileName, candidate.profileFolder);
          return (
            <TableRow key={`${candidate.extensionId}:${candidate.profileFolder}:${candidate.version}`}>
              <TableCell>{catalogEntry(candidate.extensionId)?.name ?? candidate.extensionId}</TableCell>
              <TableCell>{profile}</TableCell>
              <TableCell>{candidate.version}</TableCell>
              <TableCell>{dateText(candidate.writtenAt)}</TableCell>
              <TableCell>
                <Button size="sm" aria-label={`Import… ${candidate.version} from ${profile}`} onClick={() => onImport({ extensionId: candidate.extensionId, profileFolder: candidate.profileFolder, version: candidate.version, profileName: candidate.profileName })} data-testid={`candidate-import-${index}`}>
                  Import…
                </Button>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
