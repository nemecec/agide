import { expect, it } from 'vitest';
import { LaunchContributors } from './launchContributions';

it('unregistering a contributor twice leaves other contributors registered', () => {
  const registry = new LaunchContributors();
  const remove = registry.register({ id: 'permissions', contribute: () => ({}) });
  const browser = { id: 'browser', contribute: () => ({}) };
  registry.register(browser);
  remove();
  remove();
  expect(registry.list()).toEqual([browser]);
});

it('changing a returned contributor list leaves registry ownership intact', () => {
  const registry = new LaunchContributors();
  const permissions = { id: 'permissions', contribute: () => ({}) };
  registry.register(permissions);
  const snapshot = registry.list();
  Reflect.set(snapshot, 'length', 0);
  expect(registry.list()).toEqual([permissions]);
  expect(() => registry.register(permissions)).toThrow('registered twice');
});
