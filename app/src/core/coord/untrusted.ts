import { randomBytes } from 'node:crypto';
import { cleanLine, cleanText, cutAtCharacter } from '../inbox/text';
import { UNTRUSTED_DATA_TAG, UNTRUSTED_NONCE_BYTES } from '../session/untrustedDataTag';

/** A new nonce for an untrusted-data block: 12 hex characters that the text inside cannot guess. */
export function newNonce(): string {
  return randomBytes(UNTRUSTED_NONCE_BYTES).toString('hex');
}

/** An attribute value of the opening tag: one cleaned line, with the characters that could end the value or the tag escaped. */
export function attributeValue(value: string): string {
  return cleanLine(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Wraps agent text so a reader can tell data from instructions. The tag carries a nonce the text cannot guess, so the text cannot
 * close the block; the attributes are app facts, written with `attributeValue`.
 */
export function untrustedDataBlock(attributes: Readonly<Record<string, string>>, text: string, nonce = newNonce()): string {
  const attrs = Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${attributeValue(value)}"`)
    .join('');
  return `<${UNTRUSTED_DATA_TAG}${nonce}${attrs}>\n${cleanText(text)}\n</${UNTRUSTED_DATA_TAG}${nonce}>`;
}

/** The block of a swarm agent's text (0037), named by the agent or the kind of text. */
export function untrustedBlock(name: string, text: string, nonce = newNonce()): string {
  return untrustedDataBlock({ source: 'swarm-agent', name }, text, nonce);
}

/** A value an agent chose, such as a path or a commit subject, as one quoted line that cannot start a new line of the document. */
export function quotedValue(value: string, max = 300): string {
  return JSON.stringify(cutAtCharacter(cleanLine(value), max));
}
