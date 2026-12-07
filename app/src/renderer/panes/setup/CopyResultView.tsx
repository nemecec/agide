import type { CopyResult } from '../../../core/setup/types';
import { Disclosure } from '../../ui/Disclosure';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { resultSentence, skipWords } from './copyModel';

/** What a copy did: the sentence, the lists of copied, skipped and replaced entries, and the paths that still name the source folder. */
export function CopyResultView({ result }: { readonly result: CopyResult }) {
  return (
    <div className="setup-result" data-testid="setup-copy-result">
      <Notice tone="success">
        {resultSentence(result)} This step is done.
      </Notice>
      {result.hookPathsRewritten > 0 ? <Hint>{`${result.hookPathsRewritten} ${result.hookPathsRewritten === 1 ? 'path' : 'paths'} to the hooks folder in settings.json now point into this profile.`}</Hint> : null}
      {result.sourcePathReferencesLeft > 0 ? <Hint>{`${result.sourcePathReferencesLeft} ${result.sourcePathReferencesLeft === 1 ? 'place in settings.json still names' : 'places in settings.json still name'} the source folder.`}</Hint> : null}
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
