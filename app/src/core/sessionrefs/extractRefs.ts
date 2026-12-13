import type { Label } from '../import/types';

export interface Reference {
  kind: Label['refKind'];
  key: string;
}

const project = '[A-Z][A-Z0-9_]{1,9}';
const jiraKey = project + '-[0-9]{1,7}';
const jiraSite = 'https://[a-zA-Z0-9-]{1,63}\\.atlassian\\.net/browse/';
const component = '[A-Za-z0-9_.-]{1,100}';
const number = '[0-9]{1,9}';
const coordinates = '(' + component + ')/(' + component + ')';
const github = 'https://github\\.com/';
const queryOrFragment = '(?:[?#][^\\s<>"\x27`()]*)?';
const prPath = coordinates + '/pull/(' + number + ')(?:/files|/commits/[0-9a-fA-F]+)?';
const prUrl = github + prPath + queryOrFragment;
const shortPr = coordinates + '#(' + number + ')';
const left = '(?<![^\\s(\\[{"\'=<,])[`*]{0,3}';
const stop = new Set(['UTF', 'ISO', 'SHA', 'CVE', 'RFC', 'HTTP', 'HTTPS', 'ASCII', 'IEC', 'IEEE']);
const pull = (owner: string, repo: string, id: string): Reference => ({ kind: 'pr', key: owner.toLowerCase() + '/' + repo.toLowerCase() + '#' + id });

function detectedJira(key: string, projects: ReadonlySet<string>): Reference | undefined {
  const prefix = key.slice(0, key.indexOf('-'));
  if (stop.has(prefix) || (projects.size > 0 && !projects.has(prefix))) return;
  return { kind: 'jira', key };
}

function pattern(plainJira: boolean): RegExp {
  const ticket = (plainJira ? '(?:' + jiraSite + '|(?<!\\w))' : jiraSite) + '(' + jiraKey + ')(?!\\w)';
  return new RegExp(left + '(?:' + prUrl + '|' + shortPr + ')(?![\\w/?#-])|' + ticket, 'g');
}
const all = pattern(true);
const urlsOnlyForJira = pattern(false);
const wholePr = new RegExp('^(?:' + prUrl + '|' + shortPr + ')$');
const githubPrefix = new RegExp('^' + github, 'i');
const wholeTypedPrPath = new RegExp('^' + prPath + '/?' + queryOrFragment + '$');
const wholeJira = new RegExp('^(?:' + jiraSite + '(' + jiraKey + ')' + queryOrFragment + '|(' + jiraKey + '))$', 'i');

export function parseRef(input: string): Reference | undefined {
  const value = input.trim();
  const match = wholePr.exec(value);
  if (match) return pull(match[1] ?? match[4]!, match[2] ?? match[5]!, match[3] ?? match[6]!);
  const ticket = wholeJira.exec(value);
  const key = ticket?.[1] ?? ticket?.[2];
  if (key) return { kind: 'jira', key: key.toUpperCase() };
}

/** The reference grammar for what a user types or pastes: `parseRef` plus a trailing slash and any case in the scheme and host of a pull request URL. */
export function parseUserRef(input: string): Reference | undefined {
  const value = input.trim();
  const prefix = githubPrefix.exec(value);
  const match = prefix && wholeTypedPrPath.exec(value.slice(prefix[0].length));
  return match ? pull(match[1]!, match[2]!, match[3]!) : parseRef(value);
}

export function parseTranscriptJira(input: string, projectKeys: readonly string[] = []): Reference | undefined {
  const ref = parseRef(input);
  if (ref?.kind === 'jira') return detectedJira(ref.key, new Set(projectKeys.map(p => p.toUpperCase())));
}

export function extractRefs(text: string, projectKeys: readonly string[] = [], plainJira = true): Reference[] {
  const projects = new Set(projectKeys.map(p => p.toUpperCase()));
  const found = new Map<string, Reference>();
  for (const match of text.matchAll(plainJira ? all : urlsOnlyForJira)) {
    const ref = match[7] ? detectedJira(match[7], projects) : pull(match[1] ?? match[4]!, match[2] ?? match[5]!, match[3] ?? match[6]!);
    if (ref) found.set(ref.key, ref);
  }
  return [...found.values()];
}
