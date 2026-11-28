import { describe, expect, it } from 'vitest';
import { APP_SURFACE_ORIGINS, isBareOrigin, isLogOrigin } from './origin';

describe('log origins', () => {
  it('keeps web origins only as bare origins', () => {
    expect(isBareOrigin('https://github.com'), 'a bare origin').toBe(true);
    expect(isBareOrigin('http://127.0.0.1:8080'), 'an origin with a port').toBe(true);
    expect(isBareOrigin('https://github.com/a'), 'a path').toBe(false);
    expect(isBareOrigin('app:notes'), 'an app origin is no web origin').toBe(false);
  });

  it('adds the fixed origins of the app surfaces and nothing else', () => {
    expect(APP_SURFACE_ORIGINS, 'notes and mounts').toEqual(['app:notes', 'app:mounts']);
    for (const origin of ['app:notes', 'app:mounts', 'https://github.com']) expect(isLogOrigin(origin), origin).toBe(true);
    for (const origin of ['app:other', 'app:notes/x', 'agide://notes', 'null', '', 'https://github.com/x']) expect(isLogOrigin(origin), origin).toBe(false);
  });
});
