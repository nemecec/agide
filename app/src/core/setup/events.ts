import type { GithubLoginProgress, SetupStatus } from './types';

/** `setup.changed` carries the whole status; `setup.github_login` the state of the in-app GitHub sign-in. */
export type SetupEvent =
  | { readonly type: 'setup.changed'; readonly status: SetupStatus }
  | ({ readonly type: 'setup.github_login' } & GithubLoginProgress);
