import { useState } from 'react';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { NOTE_ICONS } from '../../ui/icons';
import { callCommand } from './commandCall';

/**
 * "Save to file" with "Not now" (0044 section 2), once per note when the text passes the size of the setting. The service decides
 * when to show it (`suggestFile` becomes `shown`); "Not now" ends the suggestion for good.
 */
export function SuggestFileBanner({ noteId }: { readonly noteId: string }) {
  const [failure, setFailure] = useState<string>();
  const run = async (id: 'note_save_to_file' | 'note_dismiss_suggestion'): Promise<void> => {
    const result = await callCommand(id, { noteId });
    setFailure(result.ok ? undefined : result.message);
  };
  return (
    <Banner
      tone="info"
      data-testid="note-suggest-file"
      message={`This note is getting long. A file keeps it outside the app and other programs can edit it.${failure === undefined ? '' : ` ${failure}`}`}
      actions={
        <>
          <Button size="sm" icon={NOTE_ICONS['save-to-file'].icon} onClick={() => void run('note_save_to_file')} data-testid="note-suggest-save">
            Save to file
          </Button>
          <Button size="sm" variant="quiet" onClick={() => void run('note_dismiss_suggestion')} data-testid="note-suggest-dismiss">
            Not now
          </Button>
        </>
      }
    />
  );
}
