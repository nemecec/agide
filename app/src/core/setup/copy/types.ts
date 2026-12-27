/** Contracts of the copy from a Claude folder (0052 section 6). The preview carries names and flags; no value of a setting, variable, header or server entry. */

/** The names of a Claude folder that can be copied. Nothing else is read for copying. */
export const COPY_ITEM_IDS = ['settings.json', 'CLAUDE.md', 'skills', 'commands', 'agents', 'hooks'] as const;
export type CopyItemId = (typeof COPY_ITEM_IDS)[number];

/** The copy stops with an error above these limits. */
export const COPY_MAX_BYTES = 50 * 1024 * 1024;
export const COPY_MAX_FILES = 5000;

/** A Claude folder the user can pick as a source. */
export interface CopySource {
  readonly path: string;
  readonly label: string;
  readonly origin: 'home' | 'environment' | 'profile';
}

export interface CopyListing {
  readonly sources: readonly CopySource[];
}

/**
 * `outside-link`: a link out of its item or out of a ticked link's folder that is not followed; `sensitive`: a path inside
 * a folder that holds secrets or the data of this app, or a link into one.
 */
export type SkipReason = 'missing-source' | 'exists' | 'not-a-regular-file' | 'missing-target' | 'link-loop' | 'target-is-a-link' | 'unreadable' | 'outside-link' | 'sensitive';

export interface SkippedEntry {
  /** Relative to the Claude folder, such as `skills/review/SKILL.md`. */
  readonly path: string;
  readonly reason: SkipReason;
}

export interface CopyItemPreview {
  readonly id: CopyItemId;
  readonly kind: 'file' | 'directory';
  /** Files that would be copied; for a directory the files below it, links that stay inside the item followed. */
  readonly files: number;
  readonly bytes: number;
  /** The target already holds this name. Without "replace" the existing files stay. */
  readonly existsInTarget: boolean;
  /** Entries of a directory that the symbolic link rule skips. A link out of the item is listed in `outsideLinks` of the preview instead. At most `PREVIEW_LIST_MAX` are listed. */
  readonly skipped: readonly SkippedEntry[];
  /** The counting stopped at a limit. */
  readonly overLimit: boolean;
}

export interface EnvName {
  readonly name: string;
  /** The name looks like it holds a secret. */
  readonly secretLike: boolean;
}

export interface SettingsPreview {
  /** The `env` entries of the file, by name only. */
  readonly envNames: readonly EnvName[];
  /** Places in the file that name the source folder. They stay unless the folder they point into is copied too. */
  readonly sourcePathReferences: number;
  /** The file is not valid JSON, so the paths of `hooks` cannot be rewritten in it. */
  readonly unreadable: boolean;
}

export type McpMark = 'env' | 'headers' | 'url-credentials' | 'arguments' | 'source-path';

export interface McpServerPreview {
  readonly name: string;
  readonly transport: 'stdio' | 'http' | 'sse' | 'unknown';
  /** Which parts of the entry may hold credentials. Values are never shown. */
  readonly marks: readonly McpMark[];
  readonly existsInTarget: boolean;
}

export interface MarketplacePreview {
  readonly name: string;
  /** A repository, a URL or a path. Absent when the source carries credentials or does not have a form a command can take. */
  readonly source?: string;
  /** Absent when the source cannot be passed on. */
  readonly command?: string;
  readonly note?: string;
}

export interface PluginPreview {
  /** `plugin@marketplace`. */
  readonly id: string;
  readonly command?: string;
  readonly note?: string;
}

/**
 * A symbolic link in a copied item that leads out of the item, elsewhere in the source or outside it, or an item that is
 * itself a link. It is not followed unless the user ticks it.
 */
export interface OutsideLink {
  /** Unique per link and stable between preview and apply: `<item>/<path of the link inside the item>`. */
  readonly id: string;
  readonly item: CopyItemId;
  /** The link's path inside the item; the item's name when the item itself is the link. */
  readonly name: string;
  /** The real folder the link leads to (the folder that holds the file for a link to a file), with the home folder as `~`. */
  readonly targetDir: string;
  /** The target lies in a folder that holds secrets or the app's own data, or holds such a folder, so the link cannot be ticked. */
  readonly refused?: 'sensitive';
}

export interface CopyPreview {
  readonly typedSource?: string;
  /** The real path of the source: links and `..` are resolved before anything is read. */
  readonly source: string;
  readonly target: string;
  readonly items: readonly CopyItemPreview[];
  readonly settings?: SettingsPreview;
  readonly mcpServers: readonly McpServerPreview[];
  /** Links out of their item in the listed items, in the order of the items. */
  readonly outsideLinks: readonly OutsideLink[];
  /** The file of the source that holds `mcpServers` is too large or not valid JSON. */
  readonly mcpUnreadable: boolean;
  readonly marketplaces: readonly MarketplacePreview[];
  readonly plugins: readonly PluginPreview[];
  readonly limits: { readonly maxBytes: number; readonly maxFiles: number };
}

export interface CopyApplyInput {
  readonly source: string;
  readonly items: readonly CopyItemId[];
  /** Names of the user-level servers to merge. */
  readonly mcpServers: readonly string[];
  /** Ids of the outside links the user ticked; they are copied as content. Absent means none. */
  readonly outsideLinks?: readonly string[];
  /** Overwrite what the target already holds. */
  readonly replace: boolean;
}

export interface CopyResult {
  /** Relative paths of every file written, replaced ones included, and those of ticked outside links; `mcpServers/<name>` for a merged server. */
  readonly copied: readonly string[];
  readonly skipped: readonly SkippedEntry[];
  /** The part of `copied` that overwrote an existing file or server entry. */
  readonly replaced: readonly string[];
  /** Places in the copied `settings.json` that still name the source folder. */
  readonly sourcePathReferencesLeft: number;
  readonly sourcePathPlaces?: readonly string[];
  readonly missingHookFiles?: readonly string[];
  /** Paths of the source `hooks` folder rewritten in `settings.json`. */
  readonly hookPathsRewritten: number;
  /** A list above was cut at `RESULT_LIST_MAX` entries. */
  readonly truncated: boolean;
}

export const PREVIEW_LIST_MAX = 20;
export const RESULT_LIST_MAX = 500;

export type CopyErrorCode = 'invalid' | 'not_found' | 'limit' | 'session_running' | 'unreadable_target';

export class CopyError extends Error {
  constructor(
    readonly code: CopyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CopyError';
  }
}
