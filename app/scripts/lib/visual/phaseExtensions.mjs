// The extensions phase of `pnpm visual-check`. Owner: w-ext-ui, which owns this whole file. The contracts step created it so that
// scripts/visual-check.mjs, which lists the phases, is not edited again by any builder: it only notes that the phase is empty.
export async function phaseExtensions(context) {
  context.run.note('phase extensions: not built yet');
}
