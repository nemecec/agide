import { describe, expect, it } from 'vitest';
import { GITHUB_DEVICE_URL, isGithubDeviceUrl, isWaiting } from './githubModel';

describe('the address the GitHub sign-in may open', () => {
  it('accepts the device page of GitHub exactly', () => {
    expect(isGithubDeviceUrl(GITHUB_DEVICE_URL), 'the device page').toBe(true);
  });

  it.each([
    ['a host that starts with github.com', 'https://github.com.evil.example/login/device'],
    ['a host that ends in github.com', 'https://evilgithub.com/login/device'],
    ['credentials that name github.com as the user', 'https://github.com@evil.example/login/device'],
    ['a user in front of github.com', 'https://user@github.com/login/device'],
    ['another port', 'https://github.com:8443/login/device'],
    ['plain http', 'http://github.com/login/device'],
    ['a script address', 'javascript:alert(1)'],
    ['a data address', 'data:text/html,hi'],
    ['a file address', 'file:///etc/passwd'],
    ['a lookalike path', 'https://github.com/login/device/../../evil'],
    ['a path that goes on', 'https://github.com/login/device/extra'],
    ['a different path', 'https://github.com/login/oauth/authorize'],
    ['a path with another case', 'https://github.com/Login/Device'],
    ['a query string', 'https://github.com/login/device?next=https://evil.example'],
    ['a fragment', 'https://github.com/login/device#x'],
    ['text that is no address', 'not an address'],
    ['an empty text', ''],
  ])('refuses %s', (_label, address) => {
    expect(isGithubDeviceUrl(address), address).toBe(false);
  });

  it('refuses a missing address', () => {
    expect(isGithubDeviceUrl(undefined), 'no address').toBe(false);
  });
});

describe('the waiting state of the sign-in', () => {
  it('needs the waiting state and a code', () => {
    expect(isWaiting({ state: 'waiting', code: 'ABCD-1234' }), 'waiting with a code').toBe(true);
    expect(isWaiting({ state: 'waiting' }), 'waiting without a code').toBe(false);
    expect(isWaiting({ state: 'failed', code: 'ABCD-1234' }), 'a code of a failed sign-in').toBe(false);
    expect(isWaiting(undefined), 'no progress').toBe(false);
  });
});
