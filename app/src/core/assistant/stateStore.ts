import { lstatSync } from 'node:fs';
import { readOwnRegularFile, writeFileAtomic } from '../profile/fsio';
import { assistantStateFileSchema } from './schemas';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantState } from './types';

export const ASSISTANT_STATE_MAX_BYTES = 16_384;
export interface AssistantStateRead {
  readonly state: AssistantState;
  readonly unreadable: boolean;
}
export interface AssistantStateStore {
  get(): AssistantStateRead;
  set(state: AssistantState): void;
}
const UNREADABLE: AssistantStateRead = { state: { enabled: false, settings: DEFAULT_ASSISTANT_SETTINGS }, unreadable: true };
const initial = (): AssistantStateRead => ({ state: { enabled: false, settings: DEFAULT_ASSISTANT_SETTINGS }, unreadable: false });

export class FileAssistantStateStore implements AssistantStateStore {
  constructor(private readonly path: string) {}
  get(): AssistantStateRead {
    try {
      lstatSync(this.path);
    } catch (error) {
      return (error as { code?: string } | null)?.code === 'ENOENT' ? initial() : UNREADABLE;
    }
    const text = readOwnRegularFile(this.path, { maxBytes: ASSISTANT_STATE_MAX_BYTES });
    if (text === undefined) return UNREADABLE;
    try {
      const parsed = assistantStateFileSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return UNREADABLE;
      const { schema: _schema, ...state } = parsed.data;
      return { state, unreadable: false };
    } catch {
      return UNREADABLE;
    }
  }
  set(state: AssistantState): void {
    writeFileAtomic(this.path, `${JSON.stringify({ schema: 1, ...state }, null, 2)}\n`);
  }
}
export class MemoryAssistantStateStore implements AssistantStateStore {
  private value = initial();
  get(): AssistantStateRead {
    return structuredClone(this.value);
  }
  set(state: AssistantState): void {
    this.value = { state: JSON.parse(JSON.stringify(state)) as AssistantState, unreadable: false };
  }
}
