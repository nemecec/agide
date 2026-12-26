import { describe, expect, it } from 'vitest';
import { isChatService, serviceForHost } from './services';
import type { ServiceId } from './types';

describe('isChatService', () => {
  it('is true for Slack and Discord and false for every other service', () => {
    const others: ServiceId[] = ['jira', 'github', 'notion', 'web'];
    expect(isChatService('slack'), 'slack').toBe(true);
    expect(isChatService('discord'), 'discord').toBe(true);
    for (const service of others) expect(isChatService(service), service).toBe(false);
  });
});

describe('serviceForHost', () => {
  it('names the service of a host in any case and with the DNS root dot', () => {
    expect(serviceForHost('GitHub.com'), 'GitHub in mixed case').toBe('github');
    expect(serviceForHost('github.com.'), 'GitHub with the root dot').toBe('github');
    expect(serviceForHost('acme.slack.com.'), 'a Slack workspace with the root dot').toBe('slack');
    expect(serviceForHost('accounts.google.com.'), 'a sign-in host with the root dot').toBeUndefined();
    expect(serviceForHost('github.com.example.org'), 'a host that only starts like GitHub').toBe('web');
  });
});
