// The tasks phase of `pnpm visual-check`. Owner: 0043 w-tasks-ui, which owns this whole file. The contracts step created it so that
// scripts/visual-check.mjs, which lists the phases, is not edited again by any builder: it only notes that the phase is empty.
export async function phaseTasks(context) {
  context.run.note('phase tasks: not built yet');
}
