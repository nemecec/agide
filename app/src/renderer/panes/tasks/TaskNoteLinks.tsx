import type { Task } from '../../../core/inbox/types';
import { NoteBacklinks } from '../notes/NoteBacklinks';

/** The notes that mention a task (`agide:task/<id>`), shown in the task's row and dialog; nothing while no note does (0044 section 4.15). */
export function TaskNoteLinks({ task }: { readonly task: Task }) {
  return <NoteBacklinks targetKind="task" target={task.id} />;
}
