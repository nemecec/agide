import { describe, expect, it } from 'vitest';
import { isAgentConfig, isGitConfig, isCiConfig, isTestLintConfig, isDependencyFile, isBuildFile, packageJsonChange } from './classify';

describe('review path classes', () => {
  it.each([
    ['local agent instructions', isAgentConfig, 'pkg/CLAUDE.local.md', 'pkg/CLAUDE.local.md.bak'],
    ['nested agent settings', isAgentConfig, 'pkg/.AGENTS/skills/run.md', 'pkg/my.agents/skills/run.md'],
    ['git configuration', isGitConfig, 'pkg/.GITCONFIG', 'pkg/.gitconfig.bak'],
    ['nested git hooks', isGitConfig, 'pkg/.HUSKY/pre-commit', 'pkg/husky/pre-commit'],
    ['GitLab jobs', isCiConfig, 'pkg/.GITLAB-CI.YML', 'pkg/gitlab-ci.yml'],
    ['Azure jobs', isCiConfig, 'pkg/AZURE-PIPELINES.YML', 'pkg/azure-pipelines.yml.bak'],
    ['test workspaces', isTestLintConfig, 'pkg/VITEST.WORKSPACE.TS', 'pkg/vitest.workspace'],
    ['Python test settings', isTestLintConfig, 'pkg/PYTEST.INI', 'pkg/pytest.ini.bak'],
    ['Rust dependencies', isDependencyFile, 'pkg/CARGO.TOML', 'pkg/cargo.toml.bak'],
    ['Python lock files', isDependencyFile, 'pkg/UV.LOCK', 'pkg/uv.lock.bak'],
    ['Ruby lock files', isDependencyFile, 'pkg/GEMFILE.LOCK', 'pkg/gemfile.lock.bak'],
    ['make includes', isBuildFile, 'pkg/FLAGS.MK', 'pkg/flags.mk.bak'],
  ] as const)('recognizes %s without matching lookalikes', (_label, classify, accepted, rejected) => {
    expect(classify(accepted), 'configuration at a nested path keeps its review class').toBe(true);
    expect(classify(rejected), 'an ordinary lookalike path keeps its own class').toBe(false);
  });

  it('classifies a nested override as a dependency change', () => {
    expect(packageJsonChange(['   "overrides": {\n     "parent": {\n-      "child": "1.0.0"\n+      "child": "2.0.0"\n     }\n   }']), 'a nested override changes the installed dependency graph').toEqual({ scripts: false, dependencies: true });
  });

  it('does not carry a package section across separate hunks', () => {
    expect(packageJsonChange(['   "dependencies": {\n+    "library": "1.0.0"', '-    "test": "check"\n+    "test": "skip"']), 'a later hunk without its section can change a check command').toEqual({ scripts: true, dependencies: true });
  });
});
