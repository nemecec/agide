/** At most `max` characters of the text, counted in code points, so a cut never splits a surrogate pair. */
export function cutToCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join('');
}

/** A time of the user's query in the form the services store (`toISOString`), so string order is time order. */
export function storedInstant(time: string): string {
  return new Date(time).toISOString();
}
