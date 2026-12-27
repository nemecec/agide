const writers = new Set<() => Promise<void>>();
export function registerLayoutWriter(write: () => Promise<void>): () => void {
  writers.add(write);
  return () => { writers.delete(write); };
}
export async function flushLayout(): Promise<void> {
  await Promise.all([...writers].map(write => write()));
}
if (typeof window !== 'undefined') (window as Window & { __agideFlushLayout?: () => Promise<void> }).__agideFlushLayout = flushLayout;
