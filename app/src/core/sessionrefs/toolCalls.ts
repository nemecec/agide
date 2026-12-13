import { parseShell } from '../permissions/shell/parse';

interface ToolFacts { jira: boolean; jiraCreate: boolean; prCreate: boolean }

export function toolFacts(name: string, command: unknown): ToolFacts {
  const parts = name.split('__');
  const tool = parts.pop()!;
  const operation = tool.replace(/[_-]/g, '').toLowerCase();
  const words = tool.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase().split(/[_-]/);
  const jira = words.includes('jira') || parts.some(part => /^jira(?:$|[_-])/i.test(part));
  const facts = {
    jira,
    jiraCreate: jira && /^(?:createjiraissue|createissue|jiracreateissue|jiracreate|createjiraticket|createticket|create)$/.test(operation),
    prCreate: operation === 'createpullrequest',
  };
  if (name !== 'Bash' || typeof command !== 'string') return facts;
  let commands;
  try { commands = parseShell(command); } catch { return facts; }
  for (const { words } of commands) {
    const args = words.map(word => word.dynamic ? '' : word.text);
    let at = 0;
    while (/^(?:[A-Za-z_]\w*=|(?:command|exec|env|then|if|do|!)$)/.test(args[at] ?? '')) at++;
    const program = args[at++]?.split('/').at(-1);
    if (program === 'jira') {
      facts.jira = true;
      if (args[at] === 'create' || (args[at] === 'issue' && args[at + 1] === 'create')) facts.jiraCreate = true;
    }
    if (program === 'gh') {
      const subcommand: string[] = [];
      for (; at < args.length && subcommand.length < 2; at++) {
        const word = args[at]!;
        if (word === '--repo' || word === '-R') at++;
        else if (!word.startsWith('--repo=') && !/^-R.+/.test(word)) subcommand.push(word);
      }
      if (subcommand[0] === 'pr' && subcommand[1] === 'create') facts.prCreate = true;
    }
  }
  return facts;
}
