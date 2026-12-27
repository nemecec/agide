import type { NodeId } from '../tree/types';
import type { JanitorSubject } from '../assistant/types';
export interface JanitorRule {
  readonly id: string;
  readonly subject: JanitorSubject;
  readonly folderId: NodeId | null;
  readonly afterDays: number;
  readonly approval: 'ask' | 'always';
  readonly enabled: boolean;
  readonly createdBy: 'user' | 'assistant_proposal';
  readonly createdAt: string;
  readonly rank: number;
}

