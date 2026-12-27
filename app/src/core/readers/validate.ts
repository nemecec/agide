import { parseTaskSource } from '../tasks/parseSource';
import { answerSchemas, type ValidAnswer } from './questions';
import { readerLine } from './readerLine';
import { READER_RESULT_MAX_CHARS, type ReaderQuestion } from './types';
export function normalizedRef(text: string): string | undefined {
  const source = parseTaskSource(text);
  return source.kind === 'pull-request' ? `${source.owner}/${source.repo}#${source.number}` : source.kind === 'jira' ? source.key : undefined;
}
export function validateAnswer(question: ReaderQuestion, text: string, candidateIds: readonly string[]): { ok: true; answer: ValidAnswer } | { ok: false; code: 'bad_output' } {
  const bad = { ok: false, code: 'bad_output' } as const;
  if (text.trim().length > READER_RESULT_MAX_CHARS) return bad;
  try {
    const value: unknown = JSON.parse(text.trim());
    if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return bad;
    const parsed = answerSchemas[question].safeParse(value);
    if (!parsed.success) return bad;
    const answer = { ...parsed.data, question } as ValidAnswer;
    if (answer.question === 'triage') {
      if (answer.placement !== null && !candidateIds.includes(answer.placement)) return bad;
      return { ok: true, answer: { ...answer, newFolderTitle: readerLine(answer.newFolderTitle), taskTitle: readerLine(answer.taskTitle) } };
    }
    if (answer.question === 'locate') {
      if (answer.nodeIds.some(id => !candidateIds.includes(id))) return bad;
      return { ok: true, answer: { ...answer, nodeIds: [...new Set(answer.nodeIds)] } };
    }
    if (answer.question === 'page_refs') {
      const refs = answer.refs.map(normalizedRef);
      if (refs.some(ref => ref === undefined)) return bad;
      return { ok: true, answer: { ...answer, refs: [...new Set(refs as string[])] } };
    }
    return { ok: true, answer };
  } catch { return bad; }
}
