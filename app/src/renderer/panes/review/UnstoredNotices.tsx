import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import { dismissUnstored, useUnstoredComments } from './unstoredComments';

/** The comments that a composer could not store once the user had left it, with their text to copy, until each is dismissed. */
export function UnstoredNotices() {
  const comments = useUnstoredComments();
  if (comments.length === 0) return null;
  return (
    <div className="review-section review-pad" data-testid="review-unstored-comments">
      {comments.map((comment) => (
        <div key={comment.id} className="review-section" data-testid="review-unstored-comment">
          <Notice tone="danger">
            Your comment on {comment.place} was not stored. Copy the text to keep it. Reason: {comment.reason}
          </Notice>
          <pre className="review-output" tabIndex={0} aria-label={`Your comment on ${comment.place}`}>
            {comment.text}
          </pre>
          <div className="review-row">
            <Button size="sm" data-testid="review-unstored-dismiss" onClick={() => dismissUnstored(comment.id)}>
              Dismiss
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
