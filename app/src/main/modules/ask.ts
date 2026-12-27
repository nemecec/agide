import type { AssistantRegistry } from '../../core/assistant/index';
import { requireInScope } from '../../core/commands/scope';
import { CommandError, type Caller } from '../../core/commands/types';
import type { HookEndpoint, HookReplyContributor } from '../../core/hooks/index';
import { createAskHandlers, registerAskCommands } from '../../core/inbox/askCommands';
import type { PostRate } from '../../core/inbox/postRate';
import { SqliteAskService } from '../../core/inbox/ask/SqliteAskService';
import { SessionNoticePlanner } from '../../core/inbox/delivery/SessionNoticePlanner';
import type { NoticeSource } from '../../core/inbox/delivery/types';
import type { AskService, InboxService, NoticeDelivery } from '../../core/inbox/index';
import type { SessionId, SessionService } from '../../core/session/index';
import type { Database } from '../../core/store/index';
import type { TreeService } from '../../core/tree/types';
import type { ModuleContext, ModuleHandle } from '../context';

/**
 * The planner that announces answers and decisions to sessions (0043 section 4.4). Asks and access requests share it.
 * A PTY session gets the line typed and submitted, under the rule for typed text (`typingRefusal` of the session module), which
 * `sendText` asks just before the text and just before the Enter: no notice answers a permission dialog. A stream-json session
 * has no such dialog and gets the line as a user message, which `sendText` of the session service writes to its stdin. A session
 * of the assistant takes only the assistant module's own notices (0054 section 3.11).
 */
export function createNoticeDelivery(
  sessions: SessionService,
  registry: Pick<AssistantRegistry, 'isAssistantSession'>,
  typingRefusal: (sessionId: SessionId) => string | undefined,
): SessionNoticePlanner {
  const accepts = (sessionId: SessionId, source: NoticeSource | undefined): boolean => source === 'assistant' || !registry.isAssistantSession(sessionId);
  return new SessionNoticePlanner({
    state: (sessionId) => {
      const info = sessions.get(sessionId);
      return info === undefined ? undefined : { status: info.status, launchPath: info.launchPath, dialogPossible: info.launchPath === 'pty' && typingRefusal(sessionId) !== undefined };
    },
    typeLine: (sessionId, line, ended, guard) => {
      sessions.sendText(sessionId, line, () => typingRefusal(sessionId) ?? guard?.()).then(ended).catch((error: unknown) => console.error('the end of a notice was not recorded', error));
    },
    writeUserMessage: (sessionId, line) => sessions.sendText(sessionId, line),
  }, accepts);
}

/** The ask service on the inbox database. */
export function createAskService(deps: { db: Database; inbox: InboxService; delivery: NoticeDelivery }): SqliteAskService {
  return new SqliteAskService({ db: deps.db, inbox: deps.inbox, delivery: deps.delivery });
}

/** The `UserPromptSubmit` contributor of the planner: the context lines of the notices queued for the session of the prompt. */
export function createNoticeContributor(delivery: NoticeDelivery): HookReplyContributor {
  return {
    id: 'inbox-notices',
    events: ['UserPromptSubmit'],
    reply: (request) => {
      const taken = delivery.takeContext(request.sessionId);
      if (taken.length === 0) return undefined;
      return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: taken.map((notice) => notice.contextLine).join('\n') } };
    },
  };
}

type LinkCheck = (caller: Caller & { kind: 'mcp' }, nodeId: string) => void;

/**
 * The folder check of `inbox_ask`'s link: `requireInScope` on the tree service. The leaf of an assistant session is out of scope
 * for every session but the assistant, also when it lies in the caller's folder.
 */
export function linkCheck(tree: TreeService, registry: Pick<AssistantRegistry, 'isAssistantLeaf'>): LinkCheck {
  return (caller, nodeId) => {
    requireInScope(tree, caller, nodeId);
    if (caller.toolSet !== 'assistant' && registry.isAssistantLeaf(nodeId)) throw new CommandError('out_of_scope', `node ${nodeId} is not in your folder`);
  };
}

/**
 * Ask module (0043 section 4.4). Owner: w-ask. It follows `inbox` and `hooks`. It registers `inbox_ask`,
 * `inbox_ask_result` and `inbox_answer`, and the notice contributor on the hook endpoint from its deps, so a
 * `UserPromptSubmit` reply carries the answers and decisions queued for that session. Session events drive the
 * shared planner: an idle session gets its pending answers, also when only its last subagent stopped or an item for its
 * permission dialog was resolved, an exited session's open calls close, and a closed
 * session's open questions are withdrawn and its queued answers marked failed. The session module revokes the MCP
 * grant at exit and close, which aborts the session's tool calls on the server.
 */
export function init(
  ctx: ModuleContext,
  deps: {
    inbox: InboxService;
    sessions: SessionService;
    hooks: HookEndpoint;
    delivery: NoticeDelivery;
    tree: TreeService;
    /** The post rate of `inbox_post`, which each question counts towards (0043 section 7). */
    postRate?: PostRate;
    /** Tells the sessions of the assistant apart. */
    registry: AssistantRegistry;
  },
): ModuleHandle<AskService> {
  const ask = createAskService({ db: ctx.db, inbox: deps.inbox, delivery: deps.delivery });
  const unsubscribers = [
    deps.sessions.subscribe((event) => {
      if (event.type === 'session.text_submitted') {
        deps.delivery.submitted?.(event.sessionId, event.text);
      } else if (event.type === 'session.exited') {
        ask.sessionEnded(event.session.id);
      } else if (event.type === 'session.closed') {
        ask.sessionClosed(event.sessionId);
      } else if (event.type === 'session.status_changed' && event.session.status === 'idle') {
        ask.deliverPending(event.session.id);
      } else if (event.type === 'session.hook' && event.hookEvent === 'SubagentStop') {
        deps.delivery.retry(event.sessionId, 2_000);
      } else if (event.type === 'session.hook' && event.hookEvent === 'Stop') {
        deps.delivery.retry(event.sessionId);
      }
    }),
    deps.inbox.subscribe((event) => {
      if (event.type === 'inbox.item_changed' && event.item.sessionId !== undefined) deps.delivery.retry(event.item.sessionId);
    }),
    deps.hooks.addContributor(createNoticeContributor(deps.delivery)),
    ask.subscribe((event) => ctx.events.emit(event)),
    registerAskCommands(ctx.commands, createAskHandlers({ ask, linkInScope: linkCheck(deps.tree, deps.registry), ...(deps.postRate === undefined ? {} : { rate: deps.postRate }) })),
  ];
  return {
    service: ask,
    dispose: () => {
      for (const off of unsubscribers) off();
      ask.dispose();
    },
  };
}
