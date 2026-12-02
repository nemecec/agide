// The notes phase of `pnpm visual-check`. Owner: 0044 w-editor, which owns this whole file. The contracts step created it so that
// scripts/visual-check.mjs, which lists the phases, is not edited again by any builder: it only notes that the phase is empty.
export async function phaseNotes(context) {
  context.run.note('phase notes: not built yet');
}
