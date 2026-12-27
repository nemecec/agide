import { cutAtCharacter } from './text';
import { ASSISTANT_TOO } from '../commands/types';
import { z } from 'zod';
import type { CommandRegistry } from '../commands/CommandRegistry';
import { requireInScope } from '../commands/scope';
import { CommandError, type Caller } from '../commands/types';
import type { ItemContext } from './ItemContext';
import { messageFrom } from './itemText';
import { httpUrl } from './urlSchema';
import type { ItemRow } from './viewTypes';
import type { ViewTracker } from './ViewTracker';
import { PostRate } from './postRate';
import { InboxError, ITEM_KINDS, ITEM_SOURCES, ITEM_STATES, URGENCIES, type InboxItem, type ItemQuery, type InboxService, type Resolution } from './types';
import type { TreeService } from '../tree/types';

export interface InboxCommandDeps {
  readonly inbox: InboxService;
  readonly tree: TreeService;
  readonly context: ItemContext;
  readonly views: ViewTracker;
  readonly now?: () => Date;
  /** The post rate per session, shared with `inbox_ask`; one of its own when the module passes none. */
  readonly rate?: PostRate;
}

export { POST_LIMIT, POST_WINDOW_MS } from './postRate';
const RESOLUTIONS = ['answered', 'approved', 'denied', 'dismissed', 'viewed', 'superseded', 'expired', 'acted'] as const;
/** What an agent can resolve an item with. */
const AGENT_RESOLUTIONS = ['superseded', 'dismissed'] as const;

/** The link of `inbox_post` and `inbox_ask`: a node of the agent's own folder and an http or https URL shown as text. */
export const postLink = z
  .object({
    nodeId: z.string().max(64).optional().describe('A node in your own folder that the item points at'),
    url: httpUrl.optional().describe('Shown to the user as text with an explicit Open action'),
  })
  .strict();

const postInput = z
  .object({
    message: z.string().min(1).max(140).describe('One line the user reads in the list and the notification'),
    details: z.string().max(8000).optional().describe('The longer description; plain text, shown on demand'),
    kind: z.enum(['status', 'failure', 'review']).default('status'),
    urgency: z.enum(URGENCIES).default('normal').describe('high is lowered to normal'),
    link: postLink.optional(),
    dedupeKey: z.string().regex(/^[a-z0-9_.-]{1,64}$/).optional().describe('A repeat with the same key updates the open item'),
  })
  .strict();

const itemRef = z.object({ itemId: z.string().min(1) }).strict();

function fail(error: unknown): never {
  if (error instanceof InboxError) throw new CommandError(error.code === 'not_found' ? 'not_found' : error.code === 'invalid' ? 'invalid_input' : 'failed', error.message);
  throw error;
}

function guarded<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    return fail(error);
  }
}

/** Registers the `inbox_*` commands. `inbox_post`, `inbox_list` and `inbox_resolve` are agent tools. */
export function registerInboxCommands(registry: CommandRegistry, deps: InboxCommandDeps): () => void {
  const { inbox, tree, context, views } = deps;
  const now = deps.now ?? (() => new Date());
  const rate = deps.rate ?? new PostRate(now);

  const row = (item: InboxItem, caller: Caller = { kind: 'ui' }, leaves?: readonly import('../tree/types').TreeNode[]): ItemRow => {
    const info = context.forItem(item, caller.kind === 'mcp' ? caller.folderId : undefined, leaves);
    return { ...item, ...(info.project ? { projectName: info.project.name } : {}), ...(info.session ? { sessionName: info.session.name } : {}) };
  };
  const requireVisible = (caller: Caller, itemId: string): InboxItem => {
    const item = inbox.get(itemId);
    if (!item) throw new CommandError('not_found', `no inbox item ${itemId}`);
    requireInScope(tree, caller, item.folderId, `inbox item ${itemId}`);
    return item;
  };
  const off = [
    registry.register({
      id: 'inbox_post',
      title: 'Post to the inbox',
      description:
        'Posts a non-blocking update to the user\'s inbox: a one-line message and an optional longer description. Use it for progress the user would want to see when they come back, not for questions you need answered now. The item belongs to your folder and session. Returns the item id; coalesced is true when a repeat updated an open item.',
      input: postInput,
      ui: false,
      mcp: true,
    toolSets: ASSISTANT_TOO,
      run: (input, { caller }) => {
        if (caller.kind !== 'mcp') throw new CommandError('invalid_input', 'inbox_post is for agent sessions; the user posts reminders with reminder_create');
        if (input.link?.nodeId !== undefined) requireInScope(tree, caller, input.link.nodeId);
        const base = {
          folderId: caller.folderId,
          source: 'agent' as const,
          origin: 'mcp:inbox_post',
          sessionId: caller.sessionId,
          textAuthor: 'agent' as const,
        };
        if (!rate.take(caller.sessionId)) {
          const result = guarded(() =>
            inbox.post({
              ...base,
              kind: 'status',
              urgency: 'low',
              message: 'More updates from this session',
              details: input.details === undefined ? input.message : cutAtCharacter(`${input.message}\n\n${input.details}`, 8000),
              dedupeKey: `more:${caller.sessionId}`,
            }),
          );
          return { itemId: result.item.id, coalesced: true };
        }
        const result = guarded(() =>
          inbox.post({
            ...base,
            kind: input.kind,
            urgency: input.urgency === 'high' ? 'normal' : input.urgency,
            message: input.message,
            ...(input.details === undefined ? {} : { details: input.details }),
            ...(input.link?.nodeId === undefined ? {} : { linkNodeId: input.link.nodeId }),
            ...(input.link?.url === undefined ? {} : { linkAnchor: { url: input.link.url } }),
            ...(input.dedupeKey === undefined ? {} : { dedupeKey: `agent:${caller.sessionId}:${input.dedupeKey}` }),
          }),
        );
        return { itemId: result.item.id, coalesced: result.coalesced };
      },
    }),
    registry.register({
      id: 'inbox_list',
      title: 'List inbox items',
      description:
        'Lists inbox items, newest first within urgency, with the project and session names. An agent sees the items of its own folder and below; the user sees all. Returns all matching open approvals and questions plus a page of other items, hasMore, waiting, and the unread count of the requested folder and below. Limit and offset apply only to other items.',
      input: z
        .object({
          states: z.array(z.enum(ITEM_STATES)).optional().describe('Default: new, seen and snoozed'),
          kinds: z.array(z.enum(ITEM_KINDS)).optional(),
          minUrgency: z.enum(URGENCIES).optional().describe('Only items of this urgency or higher'),
          sources: z.array(z.enum(ITEM_SOURCES)).max(ITEM_SOURCES.length).optional().describe('The producer classes: hook, agent, app or scheduler'),
          text: z.string().max(200).optional().describe('Case-insensitive text in the message or the details'),
          folderId: z.string().min(1).max(64).optional().describe('Only the items of this folder and below. Default: your own folder; the user sees all folders'),
          sessionId: z.string().min(1).max(64).optional().describe('Only the items of this session'),
          limit: z.number().int().min(1).max(200).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .strict(),
      ui: {},
      mcp: true,
      run: (input, { caller }) => {
        if (caller.kind === 'mcp' && input.folderId !== undefined) requireInScope(tree, caller, input.folderId);
        const folderId = input.folderId ?? (caller.kind === 'mcp' ? caller.folderId : undefined);
        const leaves = caller.kind === 'mcp' ? tree.list() : undefined;
        const query: ItemQuery = {
          ...(folderId === undefined ? {} : { folderId }),
          states: input.states ?? ['new', 'seen', 'snoozed'],
          ...(input.kinds === undefined ? {} : { kinds: input.kinds }),
          ...(input.minUrgency === undefined ? {} : { minUrgency: input.minUrgency }),
          ...(input.sources === undefined ? {} : { sources: input.sources }),
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        };
        const waiting = inbox.list({ ...query, needsAnswer: true });
        const others = inbox.list({ ...query, needsAnswer: false, limit: input.limit + 1, offset: input.offset });
        return {
          items: [...waiting, ...others.slice(0, input.limit)].map((item) => row(item, caller, leaves)),
          unread: inbox.unreadCount(folderId),
          waiting: waiting.length,
          hasMore: others.length > input.limit,
        };
      },
    }),
    registry.register({
      id: 'inbox_resolve',
      title: 'Resolve an inbox item',
      description:
        'Marks an inbox item done. An agent can resolve only the items it posted itself, for example when an update no longer applies; the resolution is superseded or dismissed.',
      input: z
        .object({ itemId: z.string().min(1), resolution: z.enum(RESOLUTIONS).default('dismissed') })
        .strict(),
      ui: {},
      mcp: true,
      run: ({ itemId, resolution }, { caller }) => {
        const item = requireVisible(caller, itemId);
        if (caller.kind === 'mcp') {
          if (item.origin !== 'mcp:inbox_post' || item.sessionId !== caller.sessionId) {
            throw new CommandError('out_of_scope', 'you can resolve only the items you posted in this session');
          }
          if (!(AGENT_RESOLUTIONS as readonly string[]).includes(resolution)) {
            throw new CommandError('invalid_input', `an agent resolves with ${AGENT_RESOLUTIONS.join(' or ')}`);
          }
        }
        return guarded(() => row(inbox.resolve(itemId, resolution as Resolution), caller));
      },
    }),
    registry.register({
      id: 'inbox_mark_seen',
      title: 'Mark inbox item seen',
      description: 'Marks an item as read.',
      input: itemRef,
      ui: {},
      mcp: false,
      mcpExempt: 'It records what the user looked at.',
      run: ({ itemId }) => guarded(() => row(inbox.markSeen(itemId))),
    }),
    registry.register({
      id: 'inbox_mark_unread',
      title: 'Mark inbox item unread',
      description: 'Marks an item as unread.',
      input: itemRef,
      ui: {},
      mcp: false,
      mcpExempt: 'It records what the user looked at.',
      run: ({ itemId }) => guarded(() => row(inbox.markUnread(itemId))),
    }),
    registry.register({
      id: 'inbox_snooze',
      title: 'Snooze inbox item',
      description: 'Hides an item until the time, then returns it as new.',
      input: z.object({ itemId: z.string().min(1), until: z.string().min(1) }).strict(),
      ui: {},
      mcp: false,
      mcpExempt: 'The user puts an item off.',
      run: ({ itemId, until }) => guarded(() => row(inbox.snooze(itemId, until))),
    }),
    registry.register({
      id: 'inbox_reopen',
      title: 'Reopen inbox item',
      description: 'Returns a done item to seen.',
      input: itemRef,
      ui: {},
      mcp: false,
      mcpExempt: 'The user puts an item back.',
      run: ({ itemId }) => guarded(() => row(inbox.reopen(itemId))),
    }),
    registry.register({
      id: 'inbox_context',
      title: 'Inbox item context',
      description: 'The project layer of an item (name and summary) and the session layer (name and status).',
      input: itemRef,
      ui: {},
      mcp: false,
      mcpExempt: 'It is the header of the card for the user.',
      run: ({ itemId }) => {
        const item = inbox.get(itemId);
        if (!item) throw new CommandError('not_found', `no inbox item ${itemId}`);
        return context.forItem(item);
      },
    }),
    registry.register({
      id: 'inbox_set_viewing',
      title: 'Report the session in view',
      description: 'Tells the inbox which session the user looks at, or none. A session in view for two seconds resolves its status items.',
      input: z.object({ sessionId: z.string().min(1).optional() }).strict(),
      ui: {},
      mcp: false,
      mcpExempt: 'It records which session the user looks at.',
      run: ({ sessionId }) => {
        views.set(sessionId);
        return { viewing: sessionId ?? null };
      },
    }),
    registry.register({
      id: 'inbox_set_project_summary',
      title: 'Set project summary',
      description: 'Sets or clears the summary of a project folder. A folder with a summary counts as a project.',
      input: z.object({ folderId: z.string().min(1), summary: z.string().max(2000).nullable() }).strict(),
      ui: {},
      mcp: false,
      mcpExempt: 'An agent proposes a draft, the user decides.',
      run: ({ folderId, summary }) => {
        try {
          context.setProjectSummary(folderId, summary === null ? null : messageFrom(summary, 2000));
        } catch (error) {
          throw new CommandError('invalid_input', error instanceof Error ? error.message : String(error));
        }
        return { updated: true };
      },
    }),
    registry.register({
      id: 'inbox_set_session_summary',
      title: 'Set session summary',
      description: 'Stores the summary of a session with its generation time. The generator of the small model calls this.',
      input: z.object({ sessionId: z.string().min(1), summary: z.string().min(1).max(400), model: z.string().max(80).optional() }).strict(),
      ui: false,
      mcp: false,
      run: ({ sessionId, summary, model }) => {
        context.setSessionSummary(sessionId, summary, model);
        return { updated: true };
      },
    }),
  ];
  return () => off.forEach((unregister) => unregister());
}
