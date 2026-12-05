import { describe, expect, it } from 'vitest';
import { fileTreeHash } from '../treeHash';
import { MAX_VERIFIED_CONTENTS_BYTES, parseVerifiedContents, type VerifiedContents, type VerifiedContentsResult } from './verifiedContents';
import { buildVerifiedContents, newSigningKey, sharedSigningKey, type SignatureShape, type VerifiedContentsOptions } from './verifiedContentsFixture';

const ID = 'a'.repeat(32);
const ROOTS = new Map([
  ['background.js', fileTreeHash(Buffer.from('// background\n'))],
  ['popup/index.html', fileTreeHash(Buffer.from('<title>popup</title>'))],
]);

const build = (over: Partial<VerifiedContentsOptions> = {}): string => buildVerifiedContents({ key: sharedSigningKey(), itemId: ID, itemVersion: '2.0', roots: ROOTS, ...over });
/** The parser answers for any text, a hostile one included, and never throws. */
function parse(text: string): VerifiedContentsResult {
  let result: VerifiedContentsResult | undefined;
  expect(() => {
    result = parseVerifiedContents(text, sharedSigningKey().spki);
  }, 'the parser answers and does not throw').not.toThrow();
  return result!;
}

function contentsOf(text: string): VerifiedContents {
  const result = parse(text);
  if (!result.ok) throw new Error(`expected a usable record, got: ${result.problem}`);
  return result.contents;
}

const problemOf = (text: string): string => {
  const result = parse(text);
  if (result.ok) throw new Error('expected a refusal');
  return result.problem;
};

describe('parseVerifiedContents: the record of a signed copy', () => {
  it('reads the item, its version and the root of each file, and says the Web Store signature verifies', () => {
    const contents = contentsOf(build());
    expect(contents.itemId, 'the extension').toBe(ID);
    expect(contents.itemVersion, 'the version').toBe('2.0');
    expect(contents.signature, 'a webstore entry that verifies').toBe('valid');
    expect([...contents.files.keys()].sort(), 'the listed paths').toEqual(['background.js', 'popup/index.html']);
    expect(contents.files.get('background.js')?.equals(ROOTS.get('background.js')!), 'the root of a file').toBe(true);
  });

  it('says missing when the payload has no webstore entry, with or without a publisher entry', () => {
    expect(contentsOf(build({ signature: 'none' })).signature, 'no entry at all').toBe('missing');
    expect(contentsOf(build({ signature: 'publisher_only' })).signature, 'the publisher entry alone').toBe('missing');
  });

  it('says invalid when a webstore entry is present and does not verify, whatever else is in the list', () => {
    const cases: [string, SignatureShape][] = [
      ['a signature over other bytes', 'wrong_bytes'],
      ['a signature that is not text', 'not_text'],
      ['a good entry and a bad one', 'valid_and_wrong'],
    ];
    for (const [what, signature] of cases) expect(contentsOf(build({ signature })).signature, what).toBe('invalid');
  });

  it('says invalid when the payload changed after it was signed, so the file lists other roots than the signer saw', () => {
    const text = build();
    const list = JSON.parse(text) as { signed_content: { payload: string; signatures: unknown[] } }[];
    const payload = JSON.parse(Buffer.from(list[0]!.signed_content.payload, 'base64url').toString('utf8')) as { item_version: string };
    payload.item_version = '9.9';
    list[0]!.signed_content.payload = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const contents = contentsOf(JSON.stringify(list));
    expect(contents.signature, 'the signature covers the old payload').toBe('invalid');
    expect(contents.itemVersion, 'the changed payload is the one that is read').toBe('9.9');
  });

  it('says invalid for a signature made by another key than the one it is checked with', () => {
    const other = newSigningKey();
    expect(contentsOf(build({ key: other })).signature, 'signed by a key that is not the Web Store key').toBe('invalid');
    expect(parseVerifiedContents(build({ key: other }), other.spki), 'checked with the signer\'s own key').toMatchObject({ ok: true, contents: { signature: 'valid' } });
  });
});

describe('parseVerifiedContents: the key', () => {
  it('checks against the Web Store key of the app when no key is passed, so a file signed by a generated key does not verify', () => {
    const result = parseVerifiedContents(build());
    expect(result, 'a usable record whose signature is not the Web Store\'s').toMatchObject({ ok: true, contents: { signature: 'invalid' } });
  });

  it('reads a text given as bytes the same as a text given as a string', () => {
    expect(parseVerifiedContents(Buffer.from(build()), sharedSigningKey().spki), 'bytes').toMatchObject({ ok: true, contents: { signature: 'valid' } });
  });
});

describe('parseVerifiedContents: a file that is not usable', () => {
  const refused: [string, () => string, RegExp][] = [
    ['text that is not JSON', () => 'not json', /not JSON/],
    ['a JSON value that is not a list', () => '{}', /list/],
    ['a list with no tree hash entry', () => '[]', /no list of tree hashes/],
    ['an entry that is not an object', () => '[1]', /no list of tree hashes/],
    ['two tree hash entries', () => build({ top: (list) => [...list, ...list] }), /more than one/],
    ['an entry with no signed content', () => '[{"description":"treehash per file"}]', /signed content/],
    ['a payload that is not base64url text', () => build({ top: (list) => [{ ...(list[0] as object), signed_content: { payload: 'not base64!', signatures: [] } }] }), /payload/],
    ['a payload that is not JSON', () => build({ top: (list) => [{ ...(list[0] as object), signed_content: { payload: Buffer.from('nope').toString('base64url'), signatures: [] } }] }), /payload/],
    ['a payload that is a list and not an object', () => build({ top: (list) => [{ ...(list[0] as object), signed_content: { payload: Buffer.from('[1]').toString('base64url'), signatures: [] } }] }), /not an object/],
    ['a payload without an item id', () => build({ payload: ({ item_id: _id, ...rest }) => rest }), /item_id/],
    ['a payload without an item version', () => build({ payload: ({ item_version: _version, ...rest }) => rest }), /item_version/],
    ['no content hashes', () => build({ payload: (payload) => ({ ...payload, content_hashes: [] }) }), /content_hashes/],
    ['two lists of tree hashes in the payload', () => build({ payload: (payload) => ({ ...payload, content_hashes: [...(payload['content_hashes'] as unknown[]), ...(payload['content_hashes'] as unknown[])] }) }), /more than one/],
    ['a format that is not treehash', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], format: 'other' }] }) }), /treehash/],
    ['a block size that Agide does not read', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], block_size: 1024 }] }) }), /block size/],
    ['a hash block size that Agide does not read', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], hash_block_size: 2048 }] }) }), /block size/],
    ['tree hashes that list no files', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], files: 'none' }] }) }), /list no files/],
    ['a file entry that is null', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], files: [null] }] }) }), /no usable path/],
    ['a file entry without a path', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], files: [{ root_hash: Buffer.alloc(32).toString('base64url') }] }] }) }), /path/],
    ['a root that is not 32 bytes', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], files: [{ path: 'a.js', root_hash: Buffer.alloc(31).toString('base64url') }] }] }) }), /root hash/],
    ['a root that is not base64url', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], files: [{ path: 'a.js', root_hash: `${Buffer.alloc(32).toString('base64url')}=` }] }] }) }), /root hash/],
    ['a root whose last character carries loose bits that decode to the same bytes', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], files: [{ path: 'a.js', root_hash: `${Buffer.alloc(32).toString('base64url').slice(0, -1)}B` }] }] }) }), /root hash/],
    ['a path listed twice', () => build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], files: [{ path: 'a.js', root_hash: Buffer.alloc(32).toString('base64url') }, { path: 'a.js', root_hash: Buffer.alloc(32, 1).toString('base64url') }] }] }) }), /twice/],
  ];

  it.each(refused)('refuses %s and says what is wrong', (_what, text, expected) => {
    expect(problemOf(text()), 'the problem').toMatch(expected);
  });

  it('starts every problem with the name of the file so that a refused row reads as the record of the files', () => {
    expect(problemOf('not json'), 'the sentence').toMatch(/^The browser's record of the files \(verified_contents\.json\) is not usable: /);
  });

  it('refuses a file larger than the limit before it parses it', () => {
    expect(problemOf(' '.repeat(MAX_VERIFIED_CONTENTS_BYTES + 1)), 'an oversized file').toMatch(/larger than/);
  });

  it('refuses a record that lists more files than Agide reads', () => {
    const roots = new Map(Array.from({ length: 50_001 }, (_, index) => [`f${index}.js`, Buffer.alloc(32)] as const));
    expect(problemOf(build({ roots })), 'too many files').toMatch(/more files/);
  });

  it('does not read a block size from a payload that has none, and accepts a payload without a hash block size', () => {
    expect(problemOf(build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], block_size: undefined }] }) })), 'no block size').toMatch(/block size/);
    const withoutHashBlockSize = build({ payload: (payload) => ({ ...payload, content_hashes: [{ ...(payload['content_hashes'] as object[])[0], hash_block_size: undefined }] }) });
    expect(contentsOf(withoutHashBlockSize).files.size, 'a payload without a hash block size').toBe(2);
  });
});
