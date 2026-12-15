import type { CheckRecord } from '../../../core/review/schemas';
import type { FailureSets, TestRef } from '../../../core/review/reports/types';
import { Disclosure } from '../../ui/Disclosure';
import { failureLists, missingText, noBaselineText, testCountsLine, testLabel, truncatedText, type FailureList } from './testResultsModel';

function TestItem({ test }: { readonly test: TestRef }) {
  const label = testLabel(test);
  return (
    <li data-testid="review-test" data-untrusted="true">
      {label.suite !== '' && <span className="review-muted review-test-suite">{label.suite} </span>}
      <span className="review-test-name">{label.name}</span>
      {label.message !== null && (
        <pre className="review-output review-test-message" tabIndex={0} aria-label="Message written by the code under test" data-testid="review-test-message">
          {label.message}
        </pre>
      )}
    </li>
  );
}

function Tests({ tests }: { readonly tests: readonly TestRef[] }) {
  return (
    <ul className="review-list">
      {tests.map((test, index) => (
        <TestItem key={`${test.key}:${index}`} test={test} />
      ))}
    </ul>
  );
}

function FailureListView({ list }: { readonly list: FailureList }) {
  return (
    <section className="review-test-list" data-testid="review-test-list" data-kind={list.kind} aria-label={list.heading}>
      <p className="review-dialog-heading" data-testid="review-test-list-heading">
        {list.heading}
      </p>
      <Tests tests={list.shown} />
      {list.rest.length > 0 && (
        <Disclosure label={`Show all ${list.total}`} data-testid="review-test-list-more">
          <Tests tests={list.rest} />
        </Disclosure>
      )}
    </section>
  );
}

/**
 * The test results of the checkpoint run under the project check (0045 section 4.6): the counts of the report, or why there are none, and the
 * failing sets against the baseline of the base. Names and messages are text the code under test wrote: they show as plain text, bounded, and
 * the view says so.
 */
export function TestResults({ checkpoint, failures }: { readonly checkpoint: CheckRecord; readonly failures: FailureSets | undefined }) {
  const counts = testCountsLine(checkpoint.tests, checkpoint.command);
  const lists = failures === undefined ? [] : failureLists(failures);
  const missing = failures === undefined ? undefined : missingText(failures);
  const noBaseline = failures === undefined || (lists.length === 0 && failures.baselineState !== 'unparsed') ? undefined : noBaselineText(failures);
  if (counts === undefined && lists.length === 0 && missing === undefined && noBaseline === undefined) return null;
  return (
    <div className="review-section" data-testid="review-tests">
      {counts !== undefined && (
        <p className="review-muted" data-testid="review-test-counts" data-kind={counts.kind}>
          {counts.text}
        </p>
      )}
      {noBaseline !== undefined && (
        <p className="review-muted" data-testid="review-test-no-baseline">
          {noBaseline}
        </p>
      )}
      {lists.map((list) => (
        <FailureListView key={list.kind} list={list} />
      ))}
      {failures?.truncated === true && (
        <p className="review-muted" data-testid="review-test-truncated">
          {truncatedText}
        </p>
      )}
      {missing !== undefined && (
        <p className="review-muted" data-testid="review-test-missing">
          {missing}
        </p>
      )}
      {lists.length > 0 && <p className="review-muted">Test names and messages are written by the code under test, so they are untrusted.</p>}
    </div>
  );
}
