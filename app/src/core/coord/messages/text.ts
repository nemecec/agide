/** At most `max` characters of the text, counted in code points, so a cut never splits a surrogate pair. */
export function cutToCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join('');
}

/** What `deliverGranted` says when the message has an entry for the recipient already, by the state of that entry. */
export function alreadyHandled(state: string): string {
  return state === 'dropped' ? 'that message was held back for this recipient already' : 'that message was delivered to this recipient already';
}

/** A time of the user's query in the form the services store (`toISOString`), so string order is time order. */
export function storedInstant(time: string): string {
  return new Date(time).toISOString();
}
