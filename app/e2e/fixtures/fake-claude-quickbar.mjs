#!/usr/bin/env node
// A stand-in for `claude` in the quick bar tests.
//   auth status      exits 0 with an authMethod, as a signed-in CLI does (the bar asks only after a failed run).
//   print mode (-p)  reads standard input, appends one line with the arguments and the input to $HOME/quickbar-calls.jsonl
//                    ($HOME passes the environment allow list of the run), and answers with the JSON envelope of a print run.
//                    The answer comes from the table below, keyed by a phrase in the request between the REQUEST marker lines.
//   anything else    is a session of the terminal pane: the session fake of the unit tests.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);

if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(`${JSON.stringify({ loggedIn: true, authMethod: 'fake' })}\n`);
  process.exit(0);
}

if (!args.includes('-p')) {
  await import('../../src/core/session/fixtures/fake-claude.mjs');
} else {
  const input = readFileSync(0, 'utf8');
  appendFileSync(join(process.env.HOME ?? '.', 'quickbar-calls.jsonl'), `${JSON.stringify({ args, input })}\n`);

  const match = /BEGIN REQUEST (\S+)\n([\s\S]*?)\nEND REQUEST \1/.exec(input);
  const request = match?.[2] ?? '';
  const object = (command, inputObject, reason) => JSON.stringify({ command, input: inputObject, reason });

  const table = [
    ['pair layout', () => object('layout_switch', { layoutId: 'pair' }, 'The request asks for the Pair layout.')],
    ['lead-in', () => `Here is the command: ${object('layout_switch', { layoutId: 'pair' }, 'It fits.')}`],
    ['fenced', () => `\`\`\`json\n${object('layout_switch', { layoutId: 'pair' }, 'It fits.')}\n\`\`\``],
    ['excluded', () => object('ui_remove_node', { nodeId: 'anything' }, 'The user wants something removed.')],
    ['unknown', () => object('frobnicate_everything', null, 'No such command, but the shape is right.')],
    ['markup', () => object('layout_switch', { layoutId: 'pair' }, 'Use <b>pair</b> for <img src=x>.')],
  ];
  const hit = table.find(([phrase]) => request.includes(phrase));
  const result = hit === undefined ? object(null, null, 'No command of the catalogue fits the request.') : hit[1]();
  process.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result })}\n`);
}
