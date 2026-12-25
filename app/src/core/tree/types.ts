import type { Unsubscribe } from '../events/EventBus';

export type NodeId = string;

/** Who wrote the title of a node; `external` is text of a page, a file or another service (0054 section 6.2). */
export type TitleSource = 'user' | 'app' | 'assistant' | 'agent' | 'external' | 'unknown';

/** The sources whose titles the personal assistant may read. */
export const TRUSTED_TITLE_SOURCES: readonly TitleSource[] = ['user', 'app', 'assistant'];

/** The source to store for a title that comes without one. */
export const titleSourceOf = (source: TitleSource | undefined): TitleSource => source ?? 'unknown';

interface NodeBase {
  readonly id: NodeId;
  /** `null` places the node at the top level of the tree. */
  readonly parentId: NodeId | null;
  readonly title: string;
  readonly titleSource: TitleSource;
  /** Set on a folder that only its owner changes (0054 section 3.1); the nodes in it do not carry it. */
  readonly sealedBy?: 'assistant';
  /** 0-based position among the siblings. Services keep sibling orders dense: 0, 1, 2, ... */
  readonly order: number;
}

export interface FolderNode extends NodeBase {
  readonly kind: 'folder';
}

/** A leaf shows one surface instance. The surface type owns the state behind `surfaceId`. */
export interface LeafNode extends NodeBase {
  readonly kind: 'leaf';
  /** A registered surface type id, such as `claude-session` or `browser-tab`. */
  readonly surfaceType: string;
  readonly surfaceId: string;
}

export type TreeNode = FolderNode | LeafNode;

export interface CreateFolderInput {
  title: string;
  /** Stored as `unknown` when absent. */
  titleSource?: TitleSource;
  parentId?: NodeId | null;
  /** Position among the new siblings; appends when absent or past the end. */
  index?: number;
}

export interface CreateLeafInput {
  title: string;
  /** Stored as `unknown` when absent. */
  titleSource?: TitleSource;
  parentId: NodeId | null;
  surfaceType: string;
  surfaceId: string;
  index?: number;
}

export interface MoveInput {
  parentId: NodeId | null;
  /** Position among the siblings after the move; appends when absent or past the end. */
  index?: number;
}

export type TreeErrorCode = 'not_found' | 'cycle' | 'parent_not_folder' | 'invalid_title' | 'sealed';

export class TreeError extends Error {
  constructor(
    readonly code: TreeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TreeError';
  }
}

/** The refusal of a change in a sealed folder, for every caller that does not hold its `SealedTree`. */
export class TreeSealedError extends TreeError {
  constructor() {
    super('sealed', "The Assistant folder belongs to the assistant; turn it off or remove it in the assistant's settings");
    this.name = 'TreeSealedError';
  }
}

/**
 * Tree events. Sibling order changes caused by an insert, move or removal do not emit separate events;
 * a consumer that shows order re-reads `children(parentId)` of the parents named in the event.
 */
export type TreeEvent =
  | { readonly type: 'tree.node_created'; readonly node: TreeNode }
  | { readonly type: 'tree.node_renamed'; readonly node: TreeNode; readonly previousTitle: string }
  | { readonly type: 'tree.node_moved'; readonly node: TreeNode; readonly fromParentId: NodeId | null }
  | {
      readonly type: 'tree.subtree_removed';
      readonly rootId: NodeId;
      readonly parentId: NodeId | null;
      /** Every removed node, the root included. Leaves among them tell surface owners to dispose. */
      readonly removed: readonly TreeNode[];
    };

/** The way into a sealed folder: every method acts inside it, and the plain tree refuses the same calls with `TreeSealedError`. */
export interface SealedTree {
  createFolder(input: CreateFolderInput): FolderNode;
  createLeaf(input: CreateLeafInput): LeafNode;
  move(id: NodeId, to: MoveInput): TreeNode;
  remove(id: NodeId): TreeNode[];
  /** Opens the folder again. */
  unseal(): void;
}

/**
 * The task tree. Operations are synchronous: the SQLite driver is synchronous and the tree is small.
 * Every operation throws `TreeError` on invalid input and leaves the tree unchanged in that case.
 */
export interface TreeService {
  /** All nodes, parents before children, siblings in order. */
  list(): TreeNode[];
  get(id: NodeId): TreeNode | undefined;
  children(parentId: NodeId | null): TreeNode[];
  createFolder(input: CreateFolderInput): FolderNode;
  createLeaf(input: CreateLeafInput): LeafNode;
  /** Throws `cycle` when the target parent is the node itself or one of its descendants. */
  move(id: NodeId, to: MoveInput): TreeNode;
  /** The new title takes the given source, `unknown` without one, never the source of the old title. */
  rename(id: NodeId, title: string, titleSource?: TitleSource): TreeNode;
  /** Removes the node and all its descendants. */
  remove(id: NodeId): TreeNode[];
  /** True when `id` equals `ancestorId` or lies below it. Used to scope MCP callers to their folder. */
  isWithin(id: NodeId, ancestorId: NodeId): boolean;
  /** Closes a folder at the top level and returns the way into it. A folder that is sealed already gives a new handle. */
  seal(folderId: NodeId, owner: 'assistant'): SealedTree;
  subscribe(listener: (event: TreeEvent) => void): Unsubscribe;
}
