import { summaryArgs } from '../summary/summaryPrompt';
import { summaryEnv } from '../summary/summaryEnv';
import { runPrint, type PrintRunInput } from '../summary/printRun';
import { hostToolsProcess } from '../summary/summaryProcess';
import { cliResultOf } from '../summary/cliResult';
import { IsolationError } from '../isolation/types';
import { READER_BUDGET_USD, READER_OUTPUT_MAX_BYTES, type ReaderFailureCode } from './types';
export function readerArgs(model: string): string[] {
  const args = summaryArgs();
  for (const [flag, value] of [['--model', model], ['--max-budget-usd', READER_BUDGET_USD.toFixed(2)]] as const) {
    const index = args.indexOf(flag);
    if (index < 0 || args.lastIndexOf(flag) !== index || args[index + 1] === undefined || args[index + 1]?.startsWith('--')) throw new Error('Reader arguments require one value per flag');
    args[index + 1] = value;
  }
  return [...args, '--restricted', '--disable-slash-commands'];
}
export function readerEnv(base: NodeJS.ProcessEnv, claudeConfigDir: string | undefined): Record<string, string> {
  return { ...summaryEnv(base, claudeConfigDir), CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' };
}
function costOf(text: string): number | undefined {
  try { const cost: unknown = (JSON.parse(text) as Record<string, unknown>)['total_cost_usd']; return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined; } catch { return undefined; }
}
export async function runReader(input: Omit<PrintRunInput, 'args' | 'prefix' | 'outputLimit'> & { readonly model: string; readonly log?: (message: string) => void }): Promise<({ text: string } | { code: ReaderFailureCode }) & { costUsd?: number }> {
  let stdout = ''; let stderr = ''; let failure: unknown;
  try { stdout = await runPrint({ ...input, args: readerArgs(input.model), outputLimit: READER_OUTPUT_MAX_BYTES, prefix: 'agide-reader-', run: input.run ?? hostToolsProcess(undefined, 'the Claude CLI for assistant readers', 'keep') }); }
  catch (error) { failure = error; const e = error as { stdout?: unknown; stderr?: unknown }; stdout = typeof e?.stdout === 'string' ? e.stdout : ''; stderr = typeof e?.stderr === 'string' ? e.stderr : ''; }
  const costUsd = costOf(stdout) ?? costOf(stderr);
  const cost = costUsd === undefined ? {} : { costUsd };
  const result = cliResultOf(stdout);
  if (failure !== undefined && result.kind !== 'error') input.log?.(failure instanceof Error ? failure.message : 'Reader process failed');
  const error = failure as { code?: string; killed?: boolean } | undefined;
  if (error?.code === 'ABORT_ERR') return { code: 'cancelled', ...cost };
  if (result.kind === 'budget' || cliResultOf(stderr).kind === 'budget') return { code: 'budget', ...cost };
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { code: 'bad_output', ...cost };
  if (failure instanceof IsolationError) return { code: 'no_cli', ...cost };
  if (result.kind === 'error') {
    const subtype: unknown = (JSON.parse(stdout) as Record<string, unknown> | null)?.['subtype'];
    input.log?.(`Reader CLI error (${typeof subtype === 'string' ? subtype.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 80) : 'unknown'}); check the sign-in.`);
    return { code: 'failed', ...cost };
  }
  if (error?.killed) return { code: 'timeout', ...cost };
  if (failure !== undefined) return { code: 'failed', ...cost };
  return result.kind === 'text' ? { text: result.text, ...cost } : { code: result.kind === 'unreadable' ? 'bad_output' : 'failed', ...cost };
}
