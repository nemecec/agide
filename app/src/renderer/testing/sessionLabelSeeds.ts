export function randomFor(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * limit);
  };
}

declare const process: { env: { AGIDE_SEQUENCE_RUNS?: string } };

export function* seedChunks(size: number) {
  const requested = Number(process.env.AGIDE_SEQUENCE_RUNS);
  const runs = Number.isSafeInteger(requested) ? Math.max(75, requested) : 75;
  for (let first = 1; first <= runs; first += size) {
    yield Array.from({ length: Math.min(size, runs - first + 1) }, (_, i) => first + i);
  }
}
