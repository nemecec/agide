import { describe, expect, it } from 'vitest';
import { ExtensionError } from './types';
import { withoutPath } from './withoutPath';

const systemError = (code: string, path: string): Error => Object.assign(new Error(`${code}: operation not permitted, open '${path}'`), { code });

describe('withoutPath', () => {
  it('turns an error of the operating system into an unavailable error that has its name and no path and no system text', () => {
    const converted = withoutPath(systemError('EACCES', '/private/place/file.js'));
    expect(converted, 'an extension error').toBeInstanceOf(ExtensionError);
    expect(converted, 'the fixed text and the code').toMatchObject({ code: 'unavailable', message: 'The extension files could not be read or written (EACCES).' });
    expect((converted as ExtensionError).message, 'no path').not.toContain('/private');
  });

  it.each(['ENOENT', 'EROFS', 'ENOSPC', 'E2BIG'])('converts %s, a name of the operating system with letters and digits after the E', (code) => {
    expect(withoutPath(systemError(code, '/p')), `${code}`).toMatchObject({ code: 'unavailable', message: `The extension files could not be read or written (${code}).` });
  });

  it('passes an error that is not one of the operating system as it is: a plain error, a database error, a lower-case code, a code with a prefix or a suffix, a code that is not text', () => {
    const passing = [
      new Error('plain'),
      systemError('ERR_SQLITE_ERROR', '/p'),
      systemError('eacces', '/p'),
      systemError('XEACCES', '/p'),
      systemError('EACCES x', '/p'),
      Object.assign(new Error('number'), { code: 13 }),
      new ExtensionError('conflict', 'a conflict'),
    ];
    for (const error of passing) expect(withoutPath(error), String(error.message)).toBe(error);
  });

  it('passes a value that is not an error as it is, even with the code of one', () => {
    for (const value of [{ code: 'EACCES', message: 'not an error' }, 'a text', null, undefined, 7]) expect(withoutPath(value), String(value)).toBe(value);
  });
});
