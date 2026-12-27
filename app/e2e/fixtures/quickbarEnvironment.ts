export function quickbarEnvironment(env: NodeJS.ProcessEnv, gh: { env: NodeJS.ProcessEnv; path: string }): NodeJS.ProcessEnv {
  return { ...env, ...gh.env, PATH: gh.path };
}
