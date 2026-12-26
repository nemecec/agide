import { contains } from './hostLaunch';
import { folded, formsOf, GUARDED, type PathLink, type ResolvedPath } from './launchDirectories';
import type { Shield } from './protectedPlaces';

/**
 * Tells the links of the user from those that an agent could have made. An agent can put a link in the place of what it
 * writes, so a link at or below a directory of the set of agent-writable directories (`AgentWritableRegistry`) is
 * *suspect*, and it must lead to what an agent writes anyway. A link anywhere else is the choice of the user.
 */

/** What the links of directories are judged by. */
export interface LinkGround {
  /** The directories of the set. */
  readonly rows: readonly string[];
  readonly trusted?: readonly string[];
  readonly trusts?: (directory: ResolvedPath) => boolean;
  readonly shield: Shield;
  /** The directories below which agents get their workspaces, each followed. */
  readonly agentRoots: readonly ResolvedPath[];
  /** The Claude directory of the profile and the paths of the default login, each followed. */
  readonly claude: readonly ResolvedPath[];
}

export interface JudgedDirectory<T extends ResolvedPath> {
  readonly directory: T;
  /** The first link on the way that an agent could have made; undefined when there is none. The end of such a link never joins the set. */
  readonly suspect: PathLink | undefined;
  /** The suspect link for which no launch may open the directory; undefined when one may. */
  readonly astray: PathLink | undefined;
}

/** True when a place lies in one of `rows`, by where its way ends. */
export const isWithin = (rows: readonly string[], { real }: { readonly real: readonly string[] }): boolean => real.some((form) => rows.some((row) => contains(folded(row), folded(form))));

/**
 * Judges the directories of one call together: a link at or below another directory of the call is suspect as well, since
 * an agent of that directory could have made it. It does not matter in which order they are given: the ends of the
 * directories without a suspect link count as rows for all others.
 */
export function judgeDirectories<T extends ResolvedPath & { readonly what?: string }>(directories: readonly T[], ground: () => LinkGround): JudgedDirectory<T>[] {
  if (directories.every(({ links }) => links.length === 0)) return directories.map((directory) => ({ directory, suspect: undefined, astray: undefined }));
  const { rows, trusted = rows, trusts = () => true, shield, agentRoots, claude } = ground();
  const set = rows.map(folded);
  const call = directories.map((directory) => ({ directory, place: folded(directory.place), real: directory.real.map(folded) }));
  type Entry = (typeof call)[number];
  /** The suspect links of one directory. The end of another directory counts for those in `opened` only, since a link that is itself suspect may lead to a place where no agent worked. */
  const places = call.map(({ place }) => ({ owner: place, area: place }));
  const areasOf = (opened: readonly Entry[]) => [...set.map((area) => ({ owner: undefined, area })), ...places, ...opened.flatMap(({ place, real }) => real.map((area) => ({ owner: place, area })))];
  const initial = areasOf([]);
  const suspects = (own: Entry, areas: ReturnType<typeof areasOf>): PathLink[] => {
    if (own.directory.links.length === 0) return [];
    return own.directory.links.filter((link) => areas.some(({ owner, area }) => owner !== own.place && contains(area, folded(link.place))));
  };
  const opened = call.filter((entry) => suspects(entry, initial).length === 0);
  const areas = areasOf(opened);
  const judged = call.map((entry) => ({ directory: entry.directory, links: suspects(entry, areas) }));
  const known = [...trusted, ...judged.filter(({ directory, links }) => links.length === 0 && trusts(directory)).flatMap(({ directory }) => formsOf(directory))].map(folded);

  const bases = new Set(agentRoots.flatMap(({ real }) => real.map(folded)));
  /** True for a link that a directory of the profile itself goes through. */
  const isOnTheWay = (link: PathLink, directory: ResolvedPath): boolean => directory.links.some(({ place }) => folded(place) === folded(link.place));
  /** True for a link into the set that leads to a place which no agent of the set writes: one that is protected, or a task base itself, which stands for the workspaces below it. */
  const isClosed = (link: PathLink, directory: ResolvedPath): boolean =>
    isWithin(known, link) &&
    !link.real.map(folded).some((form) => known.some((row) => contains(row, form) && !shield(row, form) && (!bases.has(form) || directory.real.some((end) => folded(end) !== form && contains(form, folded(end))))));
  /** True for a directory other than the Claude directory of a launch that lies in one: the settings there hold commands that run outside every sandbox. Where each suspect link is one that a Claude directory itself goes through, as a `~/.claude` in a repository of dotfiles, the user named the directory. */
  const opensClaude = (directory: T, links: readonly PathLink[]): boolean =>
    directory.what !== GUARDED.claude &&
    isWithin(claude.flatMap(({ real }) => real), directory) &&
    !claude.some((own) => links.every((link) => isOnTheWay(link, own)));

  return judged.map(({ directory, links }) => {
    const [first] = links;
    return { directory, suspect: first, astray: first !== undefined && (!isWithin(known, directory) || opensClaude(directory, links)) ? first : links.find((link) => isClosed(link, directory)) ?? links.find((link) => known.some((row) => row !== folded(link.place) && contains(row, folded(link.place))) && isClosed(directory, directory)) };
  });
}
