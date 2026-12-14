import { describe, expect, it } from 'vitest';
import { ACCESS_ACTIONS } from './types';
import {
  ACCESS_CARD_TITLE,
  accessDismissTitle,
  ALWAYS_HINT,
  alwaysLabel,
  callHint,
  CALL_ENDED_HINT,
  CALL_WAITS_HINT,
  cardScopes,
  diffLines,
  expectedOf,
  grantLabel,
  isReadOnlyWrite,
  openLabel,
  SESSION_CLOSED_HINT,
  SESSION_HINT,
  sizeText,
} from './accessCard';

describe('the access card model', () => {
  it('drops the session scope for a session without a running process and keeps the rest', () => {
    expect(cardScopes({ offered: ['once', 'session', 'always'] }, true), 'a running session').toEqual(['once', 'session', 'always']);
    expect(cardScopes({ offered: ['once', 'session', 'always'] }, false), 'an exited session: once and always only').toEqual(['once', 'always']);
    expect(cardScopes({ offered: ['once'] }, true), 'a removal offers once only').toEqual(['once']);
  });

  it('names the target kind on the always and open buttons', () => {
    expect(alwaysLabel({ action: 'note.read', target: { kind: 'note', id: 'n', nodeId: 'x' } }), 'note').toBe('Allow always for this note');
    expect(alwaysLabel({ action: 'mount.read', target: { kind: 'mount', id: 'm', nodeId: 'x' } }), 'mount').toBe('Allow always for this mount');
    expect(openLabel({ target: { kind: 'note', id: 'n', nodeId: 'x' } }), 'note').toBe('Open note');
    expect(openLabel({ target: { kind: 'mount', id: 'm', nodeId: 'x' } }), 'mount').toBe('Open file');
    expect(openLabel({ target: { kind: 'session', id: 's', nodeId: 'x' } }), 'session').toBe('Open session');
    expect(openLabel({ target: { kind: 'resource', id: 'r', nodeId: 'x' } }), 'resource').toBe('Open resource');
    expect(alwaysLabel({ action: 'session.label', target: { kind: 'session', id: 's', nodeId: 'x' } }), 'session').toBe('Allow always for this session');
  });

  it('words the always button of a message to a task session as the setting it changes', () => {
    expect(alwaysLabel({ action: 'message.reach', target: { kind: 'session', id: 's', nodeId: 'x' } }), 'the setting for every swarm agent').toBe('Always allow swarm agents to message the tasks they start');
  });

  it('describes what the session scope and the always scope of a message to a task session do', () => {
    expect(SESSION_HINT['message.reach'], 'the grant is for the pair and ends with the run of the agent or the task session').toBe('Later messages of this agent to this task session need no card until this run of the agent ends or the task session ends.');
    expect(ALWAYS_HINT['message.reach'], 'the setting').toBe('Lets swarm agents message the tasks they start without asking.');
    for (const hint of [SESSION_HINT['message.reach'], ALWAYS_HINT['message.reach']]) expect(hint, 'a hint states the rule of the grant').not.toMatch(/\b(now|no longer|was|still|anymore)\b/i);
  });

  it('has a card title, a session hint and a grant label for every action', () => {
    for (const action of ACCESS_ACTIONS) {
      expect(ACCESS_CARD_TITLE[action], `the card title of ${action}`).toMatch(/^The agent .+\.$/);
      expect(typeof SESSION_HINT[action], `the session hint of ${action}`).toBe('string');
      expect(grantLabel({ action, effect: 'allow' }), `the grant label of ${action}`).not.toBe('');
    }
    expect(ACCESS_CARD_TITLE['session.label'], 'a label on its own session').toBe('The agent proposes a label on its own session.');
    expect(ACCESS_CARD_TITLE['message.reach'], 'a message to a task session').toBe('The agent asks to message a task session it started.');
    expect(accessDismissTitle({ action: 'session.label' }), 'a dismissed label proposal is a deny with no quiet deny').toBe('Denies the request and hides this item.');
    expect(accessDismissTitle({ action: 'message.reach' }), 'a dismissed message request is a deny with no quiet deny').toBe('Denies the request and hides this item.');
  });

  it('has no hint of a session or an always scope for the label proposal, which the user can only allow once or deny', () => {
    expect(SESSION_HINT['session.label'], 'no session scope to describe').toBe('');
    expect(ALWAYS_HINT['session.label'], 'no always scope to describe').toBe('');
    expect(cardScopes({ offered: ['once'] }, true), 'only Allow once is shown').toEqual(['once']);
    expect(grantLabel({ action: 'session.label', effect: 'allow' }), 'the grant label of a label on its own session').toBe('Label its own session');
  });

  it('reads a mount write without a session scope as a write into a read-only mount', () => {
    expect(isReadOnlyWrite({ action: 'mount.write', offered: ['once'] }), 'read-only mount').toBe(true);
    expect(isReadOnlyWrite({ action: 'mount.write', offered: ['once', 'session'] }), 'read-write mount').toBe(false);
    expect(isReadOnlyWrite({ action: 'note.change', offered: ['once'] }), 'not a write').toBe(false);
  });

  it('says that dismissing the item denies the request, and for reads and removals names the action whose later requests are refused until the session ends', () => {
    expect(accessDismissTitle({ action: 'note.change' }), 'a change').toBe('Denies the request and hides this item.');
    expect(accessDismissTitle({ action: 'mount.write' }), 'a write').toBe('Denies the request and hides this item.');
    expect(accessDismissTitle({ action: 'note.read' }), 'a read of a note gets the quiet deny of reads').toBe(
      'Denies the request and hides this item. Later reads of this note by this session are refused without a card until the session ends.',
    );
    expect(accessDismissTitle({ action: 'mount.read' }), 'a read of a mount gets the quiet deny of reads').toBe(
      'Denies the request and hides this item. Later reads of this path by this session are refused without a card until the session ends.',
    );
    expect(accessDismissTitle({ action: 'note.remove' }), 'a removal gets the quiet deny of removals').toBe(
      'Denies the request and hides this item. Later removals of these notes by this session are refused without a card until the session ends.',
    );
    expect(accessDismissTitle(undefined), 'a payload without an action still says that it denies').toBe('Denies the request and hides this item.');
  });

  it('tells whether the call still waits, and that no agent hears of a decision once the session was closed', () => {
    expect(callHint({ callState: 'waiting', delivery: 'none' }), 'waiting').toBe(CALL_WAITS_HINT);
    expect(callHint({ callState: 'returned', delivery: 'none' }), 'returned').toBe(CALL_ENDED_HINT);
    expect(callHint({ callState: 'closed', delivery: 'none' }), 'closed').toBe(CALL_ENDED_HINT);
    expect(callHint({ callState: 'closed', delivery: 'failed' }), 'a closed session').toBe(SESSION_CLOSED_HINT);
    expect(SESSION_CLOSED_HINT, 'the hint promises no notice').not.toMatch(/it is told/);
  });

  it('carries back the revision, the file hash, including a new file, and the removal digest the card showed', () => {
    expect(expectedOf({ targetTitle: 't', diff: { before: '', after: 'x', revision: 4 } }), 'a note revision').toEqual({ expectedRevision: 4 });
    expect(expectedOf({ targetTitle: 't', diff: { before: '', after: 'x', sha256: null } }), 'a new file').toEqual({ expectedSha256: null });
    expect(expectedOf({ targetTitle: 't', digest: 'd1' }), 'a removal').toEqual({ expectedDigest: 'd1' });
    expect(expectedOf({ targetTitle: 't' }), 'a read carries nothing').toEqual({});
  });

  it('diffs lines in the order of a unified diff', () => {
    expect(diffLines('a\nb\nc', 'a\nB\nc\nd'), 'a changed line and an added one').toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'B' },
      { kind: 'same', text: 'c' },
      { kind: 'added', text: 'd' },
    ]);
    expect(diffLines('', 'new'), 'a new file').toEqual([{ kind: 'added', text: 'new' }]);
    expect(diffLines('old', ''), 'an emptied file').toEqual([{ kind: 'removed', text: 'old' }]);
    expect(diffLines('x\ny', 'x\ny'), 'no change').toEqual([
      { kind: 'same', text: 'x' },
      { kind: 'same', text: 'y' },
    ]);
  });

  it('shows a very large change as the old text removed and the new text added', () => {
    const before = Array.from({ length: 2100 }, (_, n) => `a${n}`).join('\n');
    const after = Array.from({ length: 2100 }, (_, n) => `b${n}`).join('\n');
    const lines = diffLines(before, after);
    expect(lines.length, 'every line once').toBe(4200);
    expect(lines[0], 'removed lines first').toEqual({ kind: 'removed', text: 'a0' });
    expect(lines[2100], 'then the added lines').toEqual({ kind: 'added', text: 'b0' });
  });

  it('writes sizes in bytes, kilobytes and megabytes', () => {
    expect([sizeText(12), sizeText(2048), sizeText(3 * 1024 * 1024)], 'sizes').toEqual(['12 B', '2.0 KB', '3.0 MB']);
  });

  it('words the card, its session hint and the grant of a mount for one path', () => {
    expect(ACCESS_CARD_TITLE['mount.read'], 'a read card is about a file or a folder').toBe('The agent asks to read this file or list this folder.');
    expect(SESSION_HINT['mount.read'], 'a read grant covers the path').toBe('Later listings and reads of this path by this session need no card until the session ends.');
    expect(SESSION_HINT['mount.write'], 'a write grant covers the file').toBe('Later writes of this session to this file apply without a card until the session ends or the mount turns read-only.');
    expect(grantLabel({ action: 'mount.read', effect: 'allow' }), 'a read grant').toBe('Read or list a path');
    expect(grantLabel({ action: 'mount.write', effect: 'allow' }), 'a write grant').toBe('Write a file');
    expect(grantLabel({ action: 'mount.read', effect: 'deny' }), 'a quiet deny').toBe('Read or list a path: denied, no card');
    expect(grantLabel({ action: 'note.read', effect: 'allow' }), 'a note grant is as before').toBe('Read the note');
  });
});
