import { parseTaskSource } from '../tasks/parseSource';
export function launchSourceOf(launch: { readonly source: string; readonly site?: string }): string | undefined {
  const text = launch.site === undefined ? launch.source : `https://${launch.site}/browse/${launch.source}`;
  const parsed = parseTaskSource(text);
  if (parsed.kind === 'pull-request') return launch.site === undefined && launch.source === `${parsed.owner}/${parsed.repo}#${parsed.number}` ? text : undefined;
  return parsed.kind === 'jira' && parsed.key === launch.source && parsed.site === launch.site ? text : undefined;
}
