import { useEffect, useState } from 'react';
import { languageFor, type EditorLanguage } from '../../../core/editor/languages';
import type { ChangesetFile } from '../../../core/review/schemas';
import { reviewModelUri } from '../../editor/modelUris';
import { getFileText, type Outcome } from './reviewApi';
import { filePath } from './reviewModel';

/** The file of the previous changeset that the old side shows in "Changes since the previous changeset". */
export interface PreviousFile {
  readonly changesetId: string;
  readonly fileIdx: number;
}

export interface FileTexts {
  /** Changes when the texts that belong to the key do. */
  readonly key: string;
  readonly originalUri: string;
  readonly modifiedUri: string;
  readonly original: string;
  readonly modified: string;
  readonly language: EditorLanguage;
}

export interface TextsInput {
  readonly changesetId: string;
  readonly file: ChangesetFile;
  readonly sincePrevious: boolean;
  readonly previous: PreviousFile | undefined;
  /** False for a file that has no text to show (binary, link, submodule, or no hunks). */
  readonly wanted: boolean;
}

export const textsKey = ({ changesetId, file, sincePrevious, previous }: TextsInput): string =>
  `${changesetId}:${String(file.idx)}:${file.oldBlob ?? '-'}:${file.newBlob ?? '-'}:${sincePrevious ? `since:${previous?.changesetId ?? '-'}:${String(previous?.fileIdx ?? '-')}` : 'base'}`;

const EMPTY = { ok: true, value: { text: '', blobId: '', bytes: 0 } } as const;

/** Reads both sides of a file through `review_file_text`; a side the file does not have is empty. */
export async function readTexts(input: TextsInput): Promise<Outcome<FileTexts>> {
  const { changesetId, file, sincePrevious, previous } = input;
  const oldSide = sincePrevious ? (previous === undefined ? Promise.resolve(EMPTY) : getFileText(previous.changesetId, previous.fileIdx, 'new')) : file.oldBlob === null ? Promise.resolve(EMPTY) : getFileText(changesetId, file.idx, 'old');
  const newSide = file.newBlob === null ? Promise.resolve(EMPTY) : getFileText(changesetId, file.idx, 'new');
  const [before, after] = await Promise.all([oldSide, newSide]);
  const failed = [before, after].find((side) => !side.ok);
  if (failed !== undefined && !failed.ok) return failed;
  if (!before.ok || !after.ok) return { ok: false, failure: { message: 'The text of the file is not available.', code: 'failed' } };
  const bytes = Math.max(before.value.bytes, after.value.bytes);
  return {
    ok: true,
    value: {
      key: textsKey(input),
      originalUri: sincePrevious && previous !== undefined ? reviewModelUri(previous.changesetId, 'new', previous.fileIdx) : reviewModelUri(changesetId, 'old', file.idx),
      modifiedUri: reviewModelUri(changesetId, 'new', file.idx),
      original: before.value.text,
      modified: after.value.text,
      language: languageFor(filePath(file), { firstLine: after.value.text.split('\n', 1)[0] ?? '', bytes }),
    },
  };
}

export interface TextsState {
  /** The texts of the last file that loaded; the diff keeps showing them while the next file loads. */
  readonly shown: FileTexts | undefined;
  readonly error: string | undefined;
  /** The file asked for has not loaded yet. */
  readonly loading: boolean;
}

/** Loads the texts of the file when it or its mode changes; an older answer never replaces a newer one. */
export function useFileTexts(input: TextsInput): TextsState {
  const key = textsKey(input);
  const [shown, setShown] = useState<FileTexts | undefined>();
  const [failed, setFailed] = useState<{ readonly key: string; readonly message: string } | undefined>();
  useEffect(() => {
    if (!input.wanted) return undefined;
    let live = true;
    void readTexts(input).then((outcome) => {
      if (!live) return;
      if (outcome.ok) {
        setShown(outcome.value);
        setFailed(undefined);
      } else setFailed({ key, message: outcome.failure.message });
    });
    return () => {
      live = false;
    };
  }, [key, input.wanted]);
  if (!input.wanted) return { shown: undefined, error: undefined, loading: false };
  const error = failed?.key === key ? failed.message : undefined;
  return { shown, error, loading: error === undefined && shown?.key !== key };
}
