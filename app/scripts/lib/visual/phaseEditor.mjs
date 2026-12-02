// The editor phase of `pnpm visual-check`. Owner: 0047 i-editor, which owns this whole file. The contracts step created it so that
// scripts/visual-check.mjs, which lists the phases, is not edited again by any builder: it only notes that the phase is empty.
export async function phaseEditor(context) {
  context.run.note('phase editor: not built yet');
}
