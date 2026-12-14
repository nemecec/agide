/**
 * The name of the tag of an untrusted-data block starts with this, and the nonce follows. `core/coord/untrusted.ts` writes the
 * blocks and `core/session/injectedText.ts` reads them, so the two cannot disagree on the tag.
 */
export const UNTRUSTED_DATA_TAG = 'untrusted-data-';

/** The size of the nonce in bytes. The tag holds it as lower-case hex digits, two for each byte. */
export const UNTRUSTED_NONCE_BYTES = 6;
