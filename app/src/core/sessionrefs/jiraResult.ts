import { parseTranscriptJira } from './extractRefs';

export function createdIssue(content: unknown, command: boolean, projects?: readonly string[]): string | undefined {
  const values = Array.isArray(content) ? content : [content];
  for (const item of values) {
    let value: unknown = item?.type === 'text' ? item.text : item;
    let key: unknown;
    if (command) {
      if (typeof value !== 'string') continue;
      const issue = /\bcreated\b(?:[ \t]+successfully)?[\s:.-]*(?:(?:issue|ticket)\s+)?((?:https:\/\/[^\s]+\/browse\/)?[A-Z][A-Z0-9_]{1,9}-\d{1,7})(?!\w)/i.exec(value);
      key = issue?.[1] ?? /^\s*(https:\/\/[\w-]+\.atlassian\.net\/browse\/[A-Z][A-Z0-9_]{1,9}-\d{1,7})(?=\s|$)/.exec(value)?.[1];
    } else {
      if (typeof value === 'string' && value.trimStart().startsWith('{')) {
        try { value = JSON.parse(value); } catch { continue; }
      }
      if (value && typeof value === 'object' && 'key' in value) key = value.key;
    }
    const ref = typeof key === 'string' && parseTranscriptJira(key, projects);
    if (ref) return ref.key;
  }
}
