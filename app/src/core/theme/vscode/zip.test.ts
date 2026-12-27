import { describe, expect, it } from 'vitest';
import { MAX_ENTRY_BYTES, ZipError, ZipReader } from './zip';
import { buildZip } from './zipFixture';

describe('ZipReader', () => {
  it('reads stored and deflated entries by name', () => {
    const zip = new ZipReader(buildZip([{ name: 'a.txt', data: 'alpha', method: 'store' }, { name: 'dir/b.txt', data: 'beta '.repeat(100) }]));
    expect(zip.names(), 'both names listed').toEqual(['a.txt', 'dir/b.txt']);
    expect(zip.read('a.txt').toString(), 'stored entry').toBe('alpha');
    expect(zip.read('dir/b.txt').toString(), 'deflated entry').toBe('beta '.repeat(100));
  });

  it('refuses bytes that are not a zip archive', () => {
    expect(() => new ZipReader(Buffer.from('not a zip file at all, just text')), 'plain text').toThrow(ZipError);
  });

  it('refuses an encrypted entry when the archive is opened', () => {
    expect(() => new ZipReader(buildZip([{ name: 'secret', data: 'x', encrypted: true }])), 'encrypted entry').toThrow(/encrypted/);
  });

  it('refuses an entry whose checksum does not match', () => {
    const zip = new ZipReader(buildZip([{ name: 'a.txt', data: 'alpha', badCrc: true }]));
    expect(() => zip.read('a.txt'), 'checksum').toThrow(/checksum/);
  });

  it('refuses to inflate an entry larger than the limit', () => {
    const zip = new ZipReader(buildZip([{ name: 'big.txt', data: Buffer.alloc(MAX_ENTRY_BYTES + 1, 97) }]));
    expect(() => zip.read('big.txt'), 'oversized entry').toThrow(/larger/);
  });

  it('reports a missing entry as an error', () => {
    expect(() => new ZipReader(buildZip([{ name: 'a', data: 'x' }])).read('b'), 'unknown name').toThrow(/no entry/);
  });
});

it('refuses duplicate names instead of choosing one payload', () => {
  expect(() => new ZipReader(buildZip([{ name: 'theme.json', data: 'first' }, { name: 'theme.json', data: 'second' }])), 'ambiguous theme').toThrow(ZipError);
});

it.each(['../theme.json', '/theme.json', 'C:/theme.json', 'dir/../../theme.json', 'dir\\theme.json', 'bad\0name'])('refuses unsafe archive name %s', name => {
  expect(() => new ZipReader(buildZip([{ name, data: '{}' }])), 'unsafe archive path').toThrow(ZipError);
});

it.each(['size', 'count', 'comment', 'disk', 'name'] as const)('refuses a damaged directory %s', field => {
  const bytes = buildZip([{ name: 'a', data: 'x', method: 'store' }]);
  const end = bytes.length - 22;
  const directory = bytes.readUInt32LE(end + 16);
  if (field === 'size') bytes.writeUInt32LE(1, end + 12);
  if (field === 'count') { bytes.writeUInt16LE(0, end + 8); bytes.writeUInt16LE(0, end + 10); }
  if (field === 'comment') bytes.writeUInt16LE(10, end + 20);
  if (field === 'disk') bytes.writeUInt16LE(1, end + 4);
  if (field === 'name') bytes.writeUInt16LE(500, directory + 28);
  expect(() => new ZipReader(bytes), 'damaged directory cannot supply a theme').toThrow(ZipError);
});

it('reads an archive with names in an old code page', () => {
  const bytes = buildZip([{ name: '1.txt', data: 'one' }, { name: '2.txt', data: 'two' }, { name: 'theme.json', data: '{}' }]);
  const directory = bytes.readUInt32LE(bytes.length - 6);
  bytes[directory + 46] = 0x82;
  bytes[directory + 46 + 5 + 46] = 0x84;
  expect(new ZipReader(bytes).read('theme.json').toString('utf8'), 'the entry with a plain name').toBe('{}');
});

it('limits inflation even when the declared size is small', () => {
  const bytes = buildZip([{ name: 'big', data: Buffer.alloc(MAX_ENTRY_BYTES + 1, 97) }]);
  const directory = bytes.readUInt32LE(bytes.length - 6);
  bytes.writeUInt32LE(1, directory + 24);
  expect(() => new ZipReader(bytes).read('big'), 'actual inflated size is capped').toThrow(ZipError);
});
