import type { CopyResult } from '../../../core/setup/types';
import { Disclosure } from '../../ui/Disclosure';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { resultSentence, skipWords } from './copyModel';

/** What a copy did: the sentence, the lists of copied, skipped and replaced entries, and the paths that still name the source folder. */
export function CopyResultView({ result }: { readonly result: CopyResult }) {
  return (
    <div className="setup-result" data-testid="setup-copy-result">
      <Notice tone={result.copied.length > 0 ? "success" : "warning"}>
        {resultSentence(result)} {result.copied.length === 0 ? 'Nothing copied. Review the skipped items and change the selection or enable Replace what exists.' : 'Review any skipped items before copying again.'}
      </Notice>
      {result.hookPathsRewritten > 0 ? <Hint>{`${result.hookPathsRewritten} ${result.hookPathsRewritten === 1 ? 'path' : 'paths'} to the hooks folder in settings.json point into this profile.`}</Hint> : null}
      {(result.missingHookFiles?.length ?? 0) > 0 ? <Hint>Files are missing: {result.missingHookFiles!.join(', ')}. Copy settings.json and these files together from here with Replace what exists.</Hint> : null}
      {(result.sourcePathPlaces?.length ?? result.sourcePathReferencesLeft) > 0 ? <Hint>These places name the old folder: {(result.sourcePathPlaces ?? ['settings.json']).join(', ')}. Change them by hand in this profile’s settings.json.</Hint> : null}
      {result.copied.length === 0 ? null : (
        <Disclosure label={`Copied (${result.copied.length})`} data-testid="setup-copy-copied">
          <ul className="setup-list">
            {result.copied.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {result.skipped.length === 0 ? null : (
        <Disclosure label={`Skipped (${result.skipped.length})`} data-testid="setup-copy-skipped">
          <ul className="setup-list">
            {result.skipped.map((entry) => (
              <li key={`${entry.path}:${entry.reason}`}>
                <code>{entry.path}</code> <span className="setup-quiet">{skipWords(entry.reason)}</span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {result.replaced.length === 0 ? null : (
        <Disclosure label={`Replaced (${result.replaced.length})`} data-testid="setup-copy-replaced">
          <ul className="setup-list">
            {result.replaced.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {result.truncated ? <Hint>The lists are cut after the first entries.</Hint> : null}
    </div>
  );
}
