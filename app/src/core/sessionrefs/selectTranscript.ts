type Probe = (file: string) => 'missing' | 'refused' | { stamp: string };

export function selectTranscript(hint: string | undefined, fallback: string | undefined, probe: Probe) {
  let pending: string | undefined;
  if (hint) {
    const reported = probe(hint);
    if (typeof reported === 'object') return { hint, selected: { file: hint, stamp: reported.stamp } };
    if (reported === 'missing') pending = hint;
  }
  if (fallback && fallback !== hint) {
    const other = probe(fallback);
    if (typeof other === 'object') return { hint: pending, selected: { file: fallback, stamp: other.stamp } };
  }
  return { hint: pending, selected: undefined };
}
