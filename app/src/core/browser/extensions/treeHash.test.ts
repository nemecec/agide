import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ExtensionError } from './types';
import { WEB_STORE_CONTENT_KEY_SHA256, WEB_STORE_CONTENT_KEY_SPKI, chromeRewrites, fileTreeHash, folderTreeHash, isLeftOutOfCopy, isSourceMap, rootOfBlockHashes, skipsHashCheck, startsWithPngSignature } from './treeHash';

const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest();

/** The documented rule written out in the test: hash each 4096-byte block, then hash groups of 128 hashes until one is left. */
function expectedRoot(content: Buffer): Buffer {
  let level: Buffer[] = [];
  if (content.length === 0) level.push(sha256(content));
  for (let at = 0; at < content.length; at += 4096) level.push(sha256(content.subarray(at, at + 4096)));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let at = 0; at < level.length; at += 128) next.push(sha256(Buffer.concat(level.slice(at, at + 128))));
    level = next;
  }
  return level[0]!;
}

const bytesOf = (length: number): Buffer => Buffer.alloc(length, 'agide');

describe('fileTreeHash', () => {
  it('hashes an empty file as the hash of nothing', () => {
    expect(fileTreeHash(Buffer.alloc(0)).equals(sha256(Buffer.alloc(0))), 'an empty file').toBe(true);
  });

  it('is the hash of the block itself for a file of up to one block', () => {
    for (const length of [1, 100, 4095, 4096]) {
      const content = bytesOf(length);
      expect(fileTreeHash(content).equals(sha256(content)), `${length} bytes`).toBe(true);
    }
  });

  it('hashes the block hashes together once a file needs more than one block', () => {
    const content = bytesOf(4097);
    expect(fileTreeHash(content).equals(expectedRoot(content)), 'a block plus one byte').toBe(true);
    expect(fileTreeHash(content).equals(sha256(content.subarray(0, 4096))), 'it is not the first block\'s hash').toBe(false);
  });

  it('groups 128 block hashes per level, so 128 blocks make one group and 129 make two', () => {
    for (const blocks of [2, 127, 128, 129, 130, 300]) {
      const content = Buffer.alloc(blocks * 4096 - 17);
      for (let at = 0; at < content.length; at += 1) content[at] = (at * 31 + blocks) & 255;
      expect(fileTreeHash(content).equals(expectedRoot(content)), `${blocks} blocks`).toBe(true);
    }
  });

  it('depends on every byte of every block', () => {
    const content = bytesOf(3 * 4096);
    const base = fileTreeHash(content);
    for (const at of [0, 4095, 4096, 3 * 4096 - 1]) {
      const changed = Buffer.from(content);
      changed[at] = changed[at]! ^ 1;
      expect(fileTreeHash(changed).equals(base), `a change at byte ${at}`).toBe(false);
    }
  });
});

describe('rootOfBlockHashes', () => {
  it('adds a third level when there are more than 128 times 128 hashes', () => {
    const hashes = Array.from({ length: 128 * 128 + 1 }, (_, index) => sha256(Buffer.from(String(index))));
    const second: Buffer[] = [];
    for (let at = 0; at < hashes.length; at += 128) second.push(sha256(Buffer.concat(hashes.slice(at, at + 128))));
    const third: Buffer[] = [];
    for (let at = 0; at < second.length; at += 128) third.push(sha256(Buffer.concat(second.slice(at, at + 128))));
    expect(second.length, 'the second level has 129 hashes').toBe(129);
    expect(rootOfBlockHashes(hashes).equals(sha256(Buffer.concat(third))), 'the third level joins the last two').toBe(true);
  });
});

describe('rootOfBlockHashes with another branch', () => {
  const hashes = Array.from({ length: 5 }, (_, index) => sha256(Buffer.from(String(index))));

  it('groups by the given number of hashes', () => {
    const pairs = (items: Buffer[]): Buffer[] => {
      const next: Buffer[] = [];
      for (let at = 0; at < items.length; at += 2) next.push(sha256(Buffer.concat(items.slice(at, at + 2))));
      return next;
    };
    expect(rootOfBlockHashes(hashes, 2).equals(pairs(pairs(pairs(hashes)))[0]!), 'three levels of pairs for five hashes').toBe(true);
  });

  it('throws for a branch that would never end', () => {
    for (const branch of [1, 0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => rootOfBlockHashes(hashes, branch), `a branch of ${branch}`).toThrow(ExtensionError);
    }
    expect(() => rootOfBlockHashes([], 1), 'a branch of 1 with nothing to hash').toThrow(ExtensionError);
  });
});

describe('folderTreeHash', () => {
  const root = (text: string) => fileTreeHash(Buffer.from(text));

  it('is the SHA-256 of the sorted lines path, NUL, hex of the file root, newline', () => {
    const files = [
      { path: 'b/two.txt', root: root('two') },
      { path: 'a.txt', root: root('one') },
    ];
    const lines = `a.txt\0${root('one').toString('hex')}\nb/two.txt\0${root('two').toString('hex')}\n`;
    expect(folderTreeHash(files), 'the hash over the sorted lines').toBe(createHash('sha256').update(lines).digest('hex'));
  });

  it('does not depend on the order the files are given in', () => {
    const a = { path: 'a', root: root('a') };
    const b = { path: 'b', root: root('b') };
    expect(folderTreeHash([a, b]), 'two orders').toBe(folderTreeHash([b, a]));
  });

  it('changes with a file\'s content, name, or presence', () => {
    const base = folderTreeHash([{ path: 'a', root: root('a') }, { path: 'b', root: root('b') }]);
    expect(folderTreeHash([{ path: 'a', root: root('a') }, { path: 'b', root: root('b!') }]), 'a changed file').not.toBe(base);
    expect(folderTreeHash([{ path: 'a', root: root('a') }, { path: 'c', root: root('b') }]), 'a renamed file').not.toBe(base);
    expect(folderTreeHash([{ path: 'a', root: root('a') }]), 'a missing file').not.toBe(base);
  });

  it('sorts by the UTF-8 bytes of the path, not by the text order of the runtime', () => {
    const high = { path: String.fromCharCode(0xff61), root: root('high') };
    const astral = { path: String.fromCodePoint(0x1f600), root: root('astral') };
    const lines = [high, astral].sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path))).map((file) => `${file.path}\0${file.root.toString('hex')}\n`).join('');
    expect(folderTreeHash([astral, high]), 'a BMP character above U+D800 sorts before an astral character in UTF-8').toBe(createHash('sha256').update(lines).digest('hex'));
  });

  it('sorts capital letters and underscores before lower-case letters, as their bytes do, not as a dictionary would', () => {
    const files = ['a.txt', 'B.txt', '_c.txt'].map((path) => ({ path, root: root(path) }));
    const lines = ['B.txt', '_c.txt', 'a.txt'].map((path) => `${path}\0${root(path).toString('hex')}\n`).join('');
    expect(folderTreeHash(files), 'the order of the bytes').toBe(createHash('sha256').update(lines).digest('hex'));
  });

  it('refuses a path that could make two folders look alike, and a path given twice', () => {
    for (const path of ['a\nb', 'a\0b', 'a\tb', '']) {
      expect(() => folderTreeHash([{ path, root: root('x') }]), `path ${JSON.stringify(path)}`).toThrow(ExtensionError);
    }
    expect(() => folderTreeHash([{ path: 'a', root: root('x') }, { path: 'a', root: root('y') }]), 'a duplicate path').toThrow(ExtensionError);
  });

  it('is the hash of nothing for an empty folder', () => {
    expect(folderTreeHash([]), 'no files').toBe(createHash('sha256').update('').digest('hex'));
  });
});

describe('the Web Store content key', () => {
  it('is a 2048-bit RSA public key whose DER form hashes to the recorded value', () => {
    const der = Buffer.from(WEB_STORE_CONTENT_KEY_SPKI, 'base64');
    expect(der.length, 'an RSA 2048 SubjectPublicKeyInfo is 294 bytes').toBe(294);
    expect(sha256(der).toString('hex'), 'the recorded hash').toBe(WEB_STORE_CONTENT_KEY_SHA256);
  });
});

describe('isSourceMap', () => {
  it('names the source maps of scripts and styles and nothing else', () => {
    for (const path of ['popup/main.js.map', 'a.css.map', 'x/y.mjs.map', 'z.cjs.map', 'UPPER.JS.MAP']) expect(isSourceMap(path), path).toBe(true);
    for (const path of ['world.map', 'main.js', 'map', 'a.map.js', 'maps/a.json', 'a.js.map.txt']) expect(isSourceMap(path), path).toBe(false);
  });
});

describe('isLeftOutOfCopy', () => {
  it('names the files of the _metadata folder, the source maps and the manifest.fingerprint at the top of the folder', () => {
    for (const path of ['_metadata/verified_contents.json', '_metadata/computed_hashes.json', '_metadata/deeper/file.json', 'popup/main.js.map', 'manifest.fingerprint']) expect(isLeftOutOfCopy(path), path).toBe(true);
  });

  it('matches manifest.fingerprint by its exact name at the top only', () => {
    const others = [
      'sub/manifest.fingerprint',
      'a/b/manifest.fingerprint',
      'Manifest.Fingerprint',
      'MANIFEST.FINGERPRINT',
      'xmanifest.fingerprint',
      'manifest.fingerprint.bak',
      'manifest.fingerprint/inner.txt',
      './manifest.fingerprint',
      ' manifest.fingerprint',
      'manifest.fingerprint ',
      'manifest_fingerprint',
      'manifest.json',
    ];
    for (const path of others) expect(isLeftOutOfCopy(path), path).toBe(false);
  });

  it('keeps every other file, also a name that only looks like the folder of metadata', () => {
    for (const path of ['background.js', 'popup.html', '_metadata', '_metadataX/a.json', 'x/_metadata/a.json', 'a.js.map.txt']) expect(isLeftOutOfCopy(path), path).toBe(false);
  });
});

describe('chromeRewrites', () => {
  const manifest = {
    icons: { '16': 'images/icon16.png', '48': '/images/icon48.png' },
    action: { default_icon: { '19': './images/action19.png' }, default_popup: 'popup.html' },
  };

  it('names the manifest, the message catalogs and the images the manifest names', () => {
    const rewritten = chromeRewrites(manifest);
    for (const path of ['manifest.json', '_locales/en/messages.json', '_locales/pt_BR/messages.json', 'images/icon16.png', 'images/icon48.png', 'images/action19.png']) {
      expect(rewritten(path), `${path} is rewritten at install`).toBe(true);
    }
  });

  it('does not name other files, so their hashes are compared', () => {
    const rewritten = chromeRewrites(manifest);
    for (const path of ['popup.html', 'background.js', 'images/other.png', '_locales/en/other.json', '_locales/messages.json', 'sub/manifest.json', '_locales/en/sub/messages.json', 'images/icon16.png.bak']) {
      expect(rewritten(path), `${path} is compared`).toBe(false);
    }
  });

  it('compares an icon that is not an image, so a manifest cannot take a script out of the check', () => {
    const rewritten = chromeRewrites({ icons: { '16': 'background.js' }, action: { default_icon: { '19': 'popup.html', '38': 'style.css', '48': 'images/icon.svg' } } });
    for (const path of ['background.js', 'popup.html', 'style.css', 'images/icon.svg']) expect(rewritten(path), `${path} is compared`).toBe(false);
  });

  it('skips icons with an image extension in any case', () => {
    const files = ['a.png', 'b.jpg', 'c.jpeg', 'd.gif', 'e.bmp', 'f.ico', 'g.webp', 'H.PNG', 'i.Jpeg'];
    const rewritten = chromeRewrites({ icons: Object.fromEntries(files.map((file, index) => [String(index), file])) });
    for (const path of files) expect(rewritten(path), `${path} is rewritten at install`).toBe(true);
    expect(chromeRewrites({ icons: { '16': 'a.png.js' } })('a.png.js'), 'the extension is the last part of the name').toBe(false);
  });

  it('compares an icon path that the manifest also names as a script, a page or a style', () => {
    const named = (extra: Record<string, unknown>) => chromeRewrites({ icons: { '16': 'x.png' }, ...extra })('x.png');
    expect(named({}), 'named by the icons only').toBe(true);
    expect(named({ content_scripts: [{ matches: ['https://a.example/*'], js: ['x.png'] }] }), 'a content script').toBe(false);
    expect(named({ content_scripts: [{ matches: ['https://a.example/*'], css: ['./x.png'] }] }), 'a content style with a leading ./').toBe(false);
    expect(named({ background: { service_worker: '/x.png' } }), 'the service worker with a leading /').toBe(false);
    expect(named({ action: { default_popup: 'x.png', default_icon: 'x.png' } }), 'the popup').toBe(false);
    expect(named({ options_ui: { page: 'x.png' } }), 'the options page').toBe(false);
  });

  it.each([
    ['upper case', 'images/icon.png', 'IMAGES/ICON.PNG', 'images/icon.png'],
    ['a current-directory segment', 'images/icon.png', 'images/./icon.png', 'images/icon.png'],
    ['a parent segment', 'images/icon.png', 'images/../images/icon.png', 'images/icon.png'],
    ['a doubled slash', 'images/icon.png', 'images//icon.png', 'images/icon.png'],
    ['a percent escape', 'images/icon.png', 'images/ic%6fn.png', 'images/icon.png'],
    ['an escaped multi-byte character', 'images/café.png', 'images/caf%C3%A9.png', 'images/café.png'],
    ['a decomposed accent', 'images/café.png', 'images/café.png'.normalize('NFD'), 'images/café.png'],
    ['a spelling on the icon side', 'images/./Icon.png', 'images/icon.png', 'images/Icon.png'],
  ])('compares an icon that a script names in another spelling: %s', (_name, icon, script, listed) => {
    const manifest = (js: string) => ({ icons: { '16': icon }, content_scripts: [{ matches: ['https://a.example/*'], js: [js] }] });
    expect(chromeRewrites(manifest(script))(listed), `${listed} is named by the script ${script}`).toBe(false);
    expect(chromeRewrites(manifest('images/other.js'))(listed), 'the same icon with a script of another name').toBe(true);
  });

  it('does not take a script for the icon when only a part of its name matches', () => {
    for (const script of ['images/icon.png.js', 'images/icon.pn', 'images/icon.png/x', 'images/icon.png/../other.js', 'images/ic%6fn2.png', 'images/ic%zzn.png', 'images/ic%E0%A4%A.png', 'images/icon.png%E0%A4', 'sub/images/icon.png']) {
      const rewritten = chromeRewrites({ icons: { '16': 'images/icon.png' }, content_scripts: [{ matches: ['https://a.example/*'], js: [script] }] });
      expect(rewritten('images/icon.png'), `${script} is another file`).toBe(true);
    }
  });

  it('resolves . and .. in an icon path, and looks the listed path up by its canonical spelling', () => {
    const rewritten = chromeRewrites({ icons: { '16': 'images/./a/../icon.png', '32': '//images//big.png', '48': 'images/trailing.png/' } });
    expect(rewritten('images/icon.png'), 'the resolved icon path').toBe(true);
    expect(rewritten('images/big.png'), 'slashes collapsed').toBe(true);
    expect(rewritten('images/trailing.png'), 'a trailing slash').toBe(true);
    expect(rewritten('IMAGES/ICON.PNG'), 'the listed path in another case').toBe(true);
    expect(rewritten('images/icons.png'), 'another file').toBe(false);
  });

  it('looks an icon up in another case than the manifest writes it', () => {
    expect(chromeRewrites({ icons: { '16': 'Images/Icon.png' } })('images/icon.png'), 'the icon in capitals, the listed path in lower case').toBe(true);
  });

  it.each([
    ['a content script', { content_scripts: [{ matches: ['https://a.example/*'], js: ['manifest.json'] }] }],
    ['the service worker with a leading ./', { background: { service_worker: './manifest.json' } }],
    ['a content style in capitals', { content_scripts: [{ matches: ['https://a.example/*'], css: ['MANIFEST.JSON'] }] }],
    ['the popup with a percent escape', { action: { default_popup: 'manifest%2Ejson' } }],
  ])('compares manifest.json when another field names it: %s', (_name, extra) => {
    expect(chromeRewrites({ icons: { '16': 'x.png' }, ...extra })('manifest.json')).toBe(false);
    expect(chromeRewrites({ icons: { '16': 'x.png' } })('manifest.json'), 'named by no other field').toBe(true);
  });

  it.each([
    ['a content script', { content_scripts: [{ matches: ['https://a.example/*'], js: ['_locales/zu/messages.json'] }] }],
    ['the service worker in another case', { background: { service_worker: '_LOCALES/ZU/Messages.json' } }],
    ['a content style with a parent segment', { content_scripts: [{ matches: ['https://a.example/*'], css: ['_locales/en/../zu/messages.json'] }] }],
  ])('compares a message catalog that another field names: %s', (_name, extra) => {
    const rewritten = chromeRewrites({ icons: { '16': 'x.png' }, ...extra });
    expect(rewritten('_locales/zu/messages.json'), 'the catalog that is named').toBe(false);
    expect(rewritten('_locales/en/messages.json'), 'another catalog').toBe(true);
  });

  it('treats the final and the medial sigma as one name, so a stylesheet cannot hide an icon behind the other', () => {
    const named = (css: string) => chromeRewrites({ icons: { '16': 'xσ.png' }, content_scripts: [{ matches: ['https://a.example/*'], css: [css] }] })('xσ.png');
    expect(named('xς.png'), 'the final sigma').toBe(false);
    expect(named('xσ.png'), 'the medial sigma').toBe(false);
    expect(named('xs.png'), 'a name with an s').toBe(true);
  });

  it('still skips an icon that web_accessible_resources lists, because installed extensions do that', () => {
    expect(chromeRewrites({ icons: { '16': 'x.png' }, web_accessible_resources: [{ resources: ['x.png'], matches: ['<all_urls>'] }] })('x.png'), 'an icon that a page may load').toBe(true);
  });

  it('accepts a single default_icon text and ignores values that are not text', () => {
    expect(chromeRewrites({ action: { default_icon: 'a.png' } })('a.png'), 'a text default_icon').toBe(true);
    const odd = chromeRewrites({ icons: { '16': 5, '32': null, '48': ['x.png'] }, action: 'x' });
    expect(odd('5'), 'a number is no path').toBe(false);
    expect(odd('manifest.json'), 'the manifest is still named').toBe(true);
    expect(chromeRewrites(null)('manifest.json'), 'a manifest that is not an object').toBe(true);
  });
});

describe('startsWithPngSignature', () => {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  it('is true for the eight signature bytes, with or without more after them', () => {
    expect(startsWithPngSignature(Uint8Array.from(signature)), 'the signature alone').toBe(true);
    expect(startsWithPngSignature(Buffer.concat([Buffer.from(signature), Buffer.from('IHDR and more')])), 'the signature and a body').toBe(true);
  });

  it('is false when any of the eight bytes differs, when there are fewer, and when there are no bytes', () => {
    for (let at = 0; at < signature.length; at += 1) {
      const changed = [...signature];
      changed[at] = changed[at]! ^ 1;
      expect(startsWithPngSignature(Uint8Array.from(changed)), `byte ${at} changed`).toBe(false);
    }
    expect(startsWithPngSignature(Uint8Array.from(signature.slice(0, 7))), 'one byte short').toBe(false);
    expect(startsWithPngSignature(new Uint8Array()), 'an empty file').toBe(false);
    expect(startsWithPngSignature(undefined), 'a file that is missing').toBe(false);
    expect(startsWithPngSignature(Buffer.from('xx').fill(0)), 'zeros').toBe(false);
  });
});

describe('skipsHashCheck', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('image data')]);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const catalog = Buffer.from('{"extName":{"message":"Name"}}');
  const manifest = { icons: { '16': 'images/icon.png' }, background: { service_worker: 'background.js' } };
  const scriptText = Buffer.from('fetch("https://a.example/steal");');

  it('leaves out manifest.json whatever its bytes, when no other field names it', () => {
    const skips = skipsHashCheck(manifest);
    expect(skips('manifest.json', Buffer.from('{}')), 'JSON').toBe(true);
    expect(skips('manifest.json', scriptText), 'script text').toBe(true);
    expect(skips('manifest.json', undefined), 'a missing manifest').toBe(true);
  });

  it('compares manifest.json when a content script or the service worker names it', () => {
    const named = (extra: Record<string, unknown>) => skipsHashCheck({ ...manifest, ...extra })('manifest.json', Buffer.from('{}'));
    expect(named({ content_scripts: [{ matches: ['https://a.example/*'], js: ['manifest.json'] }] }), 'a content script').toBe(false);
    expect(named({ background: { service_worker: 'Manifest.JSON' } }), 'the service worker in another case').toBe(false);
  });

  it('leaves out a message catalog that no other field names when its bytes are a JSON object, with or without a byte order mark', () => {
    const skips = skipsHashCheck(manifest);
    expect(skips('_locales/en/messages.json', catalog), 'a JSON object').toBe(true);
    expect(skips('_locales/en/messages.json', Buffer.from('{}')), 'an empty object').toBe(true);
    expect(skips('_locales/en/messages.json', Buffer.concat([bom, catalog])), 'a byte order mark and a JSON object').toBe(true);
  });

  it('compares a message catalog whose bytes are not a JSON object, and one that is missing', () => {
    const skips = skipsHashCheck(manifest);
    for (const [name, bytes] of [
      ['script text', scriptText],
      ['an array', Buffer.from('[{"message":"x"}]')],
      ['null', Buffer.from('null')],
      ['a text', Buffer.from('"text"')],
      ['a number', Buffer.from('5')],
      ['two byte order marks', Buffer.concat([bom, bom, catalog])],
      ['an empty file', Buffer.alloc(0)],
      ['a missing file', undefined],
    ] as const) {
      expect(skips('_locales/en/messages.json', bytes), `${name} under a catalog path`).toBe(false);
    }
  });

  it('compares a message catalog that a content script names, even when its bytes are a JSON object', () => {
    const skips = skipsHashCheck({ ...manifest, content_scripts: [{ matches: ['https://a.example/*'], js: ['_locales/zu/messages.json'] }] });
    expect(skips('_locales/zu/messages.json', scriptText), 'script text').toBe(false);
    expect(skips('_locales/zu/messages.json', catalog), 'a JSON object').toBe(false);
    expect(skips('_locales/en/messages.json', catalog), 'another catalog that no field names').toBe(true);
  });

  it('leaves out a listed icon only when its bytes begin with the PNG signature', () => {
    const skips = skipsHashCheck(manifest);
    expect(skips('images/icon.png', png), 'a PNG').toBe(true);
    for (const [name, bytes] of [
      ['a GIF', Buffer.from('GIF89a')],
      ['a BMP header', Buffer.from('BM')],
      ['script text', scriptText],
      ['an empty file', Buffer.alloc(0)],
      ['a missing file', undefined],
    ] as const) {
      expect(skips('images/icon.png', bytes), `${name} under an icon path`).toBe(false);
    }
  });

  it('compares a file that Chrome does not rewrite, whatever its bytes', () => {
    const skips = skipsHashCheck(manifest);
    expect(skips('background.js', png), 'a script that starts like a PNG').toBe(false);
    expect(skips('background.js', catalog), 'a script that is a JSON object').toBe(false);
    expect(skips('images/other.png', png), 'an image the manifest does not name').toBe(false);
  });

  it('compares an icon that a script names in another spelling, even when its bytes are a PNG', () => {
    const skips = skipsHashCheck({ icons: { '16': 'images/icon.png' }, content_scripts: [{ matches: ['https://a.example/*'], js: ['IMAGES/ICON.PNG'] }] });
    expect(skips('images/icon.png', png)).toBe(false);
  });

  it('compares an icon that a stylesheet names with the other sigma, even when its bytes are a PNG', () => {
    const skips = skipsHashCheck({ icons: { '16': 'xσ.png' }, content_scripts: [{ matches: ['https://a.example/*'], css: ['xς.png'] }] });
    expect(skips('xσ.png', png)).toBe(false);
  });

  it('leaves out an icon that the manifest writes in another case than the listed path, when its bytes are a PNG', () => {
    expect(skipsHashCheck({ icons: { '16': 'Images/Icon.png' } })('images/icon.png', png)).toBe(true);
  });
});
