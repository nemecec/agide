import { describe, expect, it } from 'vitest';
import { cpuMilliseconds } from '../../fixtures/cpuTime';
import { ACTION_CLASSES } from '../classTable';
import { ToolCallInspector } from '../inspector';
import type { InspectorDecision, GateFile } from '../types';
import { classifyBash } from './classify';

const gate: GateFile = { schema: 1, sessionId: 's1', table: ACTION_CLASSES, outward: {}, allowedHosts: [], inboxDir: '/inbox' };
const inspector = new ToolCallInspector();
const inspect = (command: string, permission_mode: string): InspectorDecision =>
  inspector.inspect({ hook_event_name: 'PreToolUse', session_id: 's1', permission_mode, tool_name: 'Bash', tool_input: { command } }, gate);
const classes = (command: string): string[] => [...new Set(classifyBash(command).map((hit) => hit.classId))];

/** Commands per program: the ones that publish, or that can, and the ones the table proves quiet. */
const COMMANDS: Readonly<Record<string, { readonly publishes: readonly string[]; readonly quiet: readonly string[] }>> = {
  docker: {
    publishes: [
      'docker push a/b',
      'docker --tls push acme/app',
      'docker --tls build --push -t acme/app .',
      'docker --tls=false push a/b',
      'docker --tls --tlsverify --context x push a/b',
      'docker -Dc prod push a/b',
      'docker -cprod push a/b',
      'docker -- push a/b',
      'docker --frobnicate push a/b',
      'docker --frobnicate x push a/b',
      'docker --frobnicate x build --push .',
      'docker --frobnicate x build --output type=registry .',
      'docker --log-lev debug push a/b',
      'docker $FLAGS push a/b',
      'docker frobnicate push a/b',
      'docker plugin push a/b',
      'docker image push a/b',
      'docker image --frobnicate push a/b',
      'docker image build --push .',
      'docker builder build --push .',
      'docker manifest push a/b',
      'docker trust sign a/b:1',
      'docker --frobnicate trust --frobnicate x sign a/b:1',
      'docker compose push',
      'docker compose publish a/b',
      'docker compose alpha publish a/b',
      'docker compose -f compose.yml push',
      'docker compose --file=compose.yml -p x --profile dev push web',
      'docker --context prod compose --ansi never push',
      'docker compose --frobnicate x push',
      'docker compose build --push web',
      'docker compose -f compose.yml build --build-arg A=1 --push',
      'docker buildx --builder remote build --push -t acme/app .',
      'docker buildx --builder=remote build --push -t acme/app .',
      'docker buildx -D b --push .',
      'docker buildx bake --push',
      'docker buildx f --push release',
      'docker buildx bake --set "*.output=type=registry"',
      'docker buildx bake --set app.push=true',
      'docker buildx imagetools create -t a/b:1 a/b:2',
      'docker buildx debug build --push .',
      'docker build --push=1 .',
      'docker build --push=$PUSH .',
      'docker build --push false',
      'docker build --frobnicate --push .',
      'docker build . --push',
      'docker build -qo type=registry .',
      'docker build -qo=type=registry .',
      'docker build --output type=image,name=a/b,push=1 .',
      'docker build --output "type=image,push=" .',
      `docker build --output '"type=registry","name=a/b"' .`,
    ],
    quiet: [
      'docker',
      'docker --context push images',
      'docker --tls --config push pull a/b',
      'docker run --rm -it alpine push',
      'docker exec web ./deploy.sh push',
      'docker tag a/b push',
      'docker help push',
      'docker frobnicate a/b',
      'docker --frobnicate images',
      'docker image inspect push',
      'docker image pull a/b push',
      'docker manifest inspect push',
      'docker trust inspect sign',
      'docker compose -f push up',
      'docker compose --profile push up -d',
      'docker compose up push',
      'docker compose build push',
      'docker compose run web push',
      'docker buildx --builder push build --load .',
      'docker buildx imagetools inspect create',
      'docker buildx bake push',
      'docker buildx bake --set "*.output=type=docker"',
      'docker build --push=false .',
      'docker build --push=0 .',
      'docker build -t push .',
      'docker build -tpush .',
      'docker build --label --push .',
      'docker build -o push .',
      'docker build -o type=local,dest=push .',
      'docker build --output type=image,push-by-digest=true,push=false .',
      'docker build --frobnicate --load .',
      'docker build push',
      'docker build -- --push',
    ],
  },
  npm: {
    publishes: [
      'npm publish',
      'npm pub',
      'npm publ --tag next',
      'npm -- publish',
      'npm --tag next publish',
      'npm --verbose --json publish',
      'npm --no-audit publish',
      'npm -gw app publish',
      'npm --json true publish',
      'npm --frobnicate publish',
      'npm --frobnicate=x publish',
      'npm --frobnicate -- publish',
      'npm --frobnicate test publish',
      'npm --regis x publish',
      'npm $FLAGS publish',
      'npm frobnicate publish',
      'npm test --frobnicate publish',
      'npm test --verbose --frobnicate x publish',
      'npm run build --frobnicate publish',
      'npm install --frobnicate publish',
      'npm exec -- npm publish',
      'npm exec npm publish',
      'npm exec npm -- publish',
      'npm x -- npm publish',
      'npm --workspace app exec -- npm publish',
      'npm exec --package npm -- npm publish',
      'npm exec npm --tag next publish',
      'npm exec docker --tag x push a/b',
      'npm exec -- npm@11 publish',
      'npm exec --call "npm publish"',
      'npm exec -c "true && npm publish"',
      'npm exec --call="npm publish"',
      'npm --call "npm publish" exec',
      'npm exec --frobnicate publish',
      'npm exec --frobnicate x -- npm publish',
      'npm exec --frobnicate x docker push a/b',
      'npm --frobnicate exec --frobnicate x y docker push a/b',
      'npm exec -- npm exec -- npm publish',
      'npm explore foo -- npm publish',
      'npm explore foo npm publish',
    ],
    quiet: [
      'npm',
      'npm $X',
      'npm frobnicate',
      'npm frobnicate -- publish',
      'npm --frobnicate test',
      'npm --tag publish test',
      'npm --tag=publish test',
      'npm test publish',
      'npm test --verbose publish',
      'npm test --verbose -- publish',
      'npm test --frobnicate -- publish',
      'npm test -t publish',
      'npm test --coverage publish',
      'npm test --no-audit publish',
      'npm run build --tag publish',
      'npm run publish',
      'npm install publish',
      'npm install --save-dev publish',
      'npm view publish',
      'npm help publish',
      'npm exec',
      'npm exec -- echo publish',
      'npm exec --frobnicate -- echo publish',
      'npm exec --package publish -- echo x',
      'npm exec -- npm test publish',
      'npm exec -- npm run publish',
      'npm exec --call "npm test"',
      'npm explore publish -- npm test',
    ],
  },
  npx: {
    publishes: [
      'npx npm publish',
      'npx -y npm publish',
      'npx --yes npm@latest publish',
      'npx -- npm publish',
      'npx -p npm npm publish',
      'npx --package=npm npm publish',
      'npx -c "npm publish"',
      'npx "npm publish"',
      'npx --frobnicate x npm publish',
      'npx pnpm@10 --filter app publish',
      'npx docker push a/b',
    ],
    quiet: ['npx', 'npx publish', 'npx eslint publish', 'npx -y prettier@3 --write publish', 'npx "playwright@$VERSION" test publish', 'npx -p publish tsc', 'npx --frobnicate tsc', 'npx npm test publish', 'npx --no-install eslint .', 'npx --frobnicate eslint .', 'npx --frobnicate eslint "$FILE"'],
  },
  pnpm: {
    publishes: [
      'pnpm publish',
      'pnpm -r publish',
      'pnpm -rF app publish',
      'pnpm --filter app publish',
      'pnpm --filter app --workspace publish',
      'pnpm --tag publish app',
      'pnpm --tag next publish',
      'pnpm -w publish',
      'pnpm recursive publish',
      'pnpm m --filter app publish',
      'pnpm recursive exec npm publish',
      'pnpm frobnicate publish',
      'pnpm test --frobnicate publish',
      'pnpm exec npm publish',
      'pnpm exec -- npm publish',
      'pnpm --filter app exec npm publish',
      'pnpm exec -c "npm publish"',
      'pnpm exec --shell-mode "npm publish" --tag next',
      'pnpm exec -c "npm --tag" next publish',
      'pnpm dlx npm publish',
      'pnpm dlx npm@latest publish',
      'pnpm --package=npm dlx npm publish',
      'pnpm dlx --package npm npm publish',
      'pnpx npm publish',
      'pnpm docker push a/b',
    ],
    quiet: [
      'pnpm',
      'pnpm $SCRIPT',
      'pnpm tsc',
      'pnpm --filter publish test',
      'pnpm -C publish install',
      'pnpm test publish',
      'pnpm test -- publish',
      'pnpm -r test publish',
      'pnpm run publish',
      'pnpm eval',
      'pnpm env use 24',
      'pnpm add publish',
      'pnpm exec tsc publish',
      'pnpm dlx create-app publish',
      'pnpm recursive run publish',
      'pnpm docker pull a/b',
    ],
  },
  yarn: {
    publishes: [
      'yarn publish',
      'yarn --tag publish next',
      'yarn --tag next publish',
      'yarn npm publish',
      'yarn --cwd app npm publish',
      'yarn npm --frobnicate publish',
      'yarn frobnicate publish',
      'yarn test --frobnicate publish',
      'yarn workspace app npm publish',
      'yarn workspace app publish',
      'yarn workspace $NAME npm publish',
      'yarn --silent workspace --json app npm publish',
      'yarn workspace app exec npm publish',
      'yarn workspace app workspace lib npm publish',
      'yarn workspaces foreach npm publish',
      'yarn workspaces run publish',
      'yarn workspaces run npm publish',
      'yarn workspaces foreach -A npm publish',
      'yarn workspaces foreach -pt -j 4 --include app npm publish',
      'yarn workspaces foreach --since npm publish',
      'yarn workspaces foreach --frobnicate x npm publish',
      'yarn workspaces foreach -A exec npm publish',
      'yarn exec npm publish',
      'yarn exec -- npm publish',
      'yarn exec "npm publish"',
      'yarn dlx npm publish',
      'yarn dlx -q npm@11 publish',
      'yarn dlx -p npm npm publish',
      'yarn workspace app docker push a/b',
    ],
    quiet: [
      'yarn',
      'yarn build',
      'yarn eval',
      'yarn --cwd publish test',
      'yarn test publish',
      'yarn run publish',
      'yarn add publish',
      'yarn npm info publish',
      'yarn workspace publish test',
      'yarn workspace app test publish',
      'yarn workspace app run publish',
      'yarn workspace app add publish',
      'yarn workspace app tsc',
      'yarn workspaces foreach -A run publish',
      'yarn workspaces foreach --include publish run build',
      'yarn workspaces list publish',
      'yarn workspaces run test publish',
      'yarn exec tsc publish',
      'yarn dlx -p publish tsc',
    ],
  },
  mvn: {
    publishes: [
      'mvn deploy',
      'mvn -B clean deploy',
      'mvn -- deploy',
      'mvn -frobnicate x deploy',
      'mvn frobnicate deploy',
      'mvn deploy:deploy-file -Dfile=a.jar',
      'mvn org.apache.maven.plugins:maven-deploy-plugin:3.1.1:deploy-file',
      'mvn deploy:deploy@release',
      'mvn site:deploy',
      'mvn clean site-deploy',
      'mvn release:perform',
      'mvn org.apache.maven.plugins:maven-release-plugin:3.0.1:perform',
      './mvnw -pl core deploy',
    ],
    quiet: ['mvn', 'mvn clean verify', 'mvn -pl deploy verify', 'mvn -Ddeploy=x install', 'mvn -D deploy install', 'mvn -Pdeploy verify', 'mvn --projects=deploy verify', 'mvn com.example:deployer:check', './mvnw -s deploy test'],
  },
  gradle: {
    publishes: [
      'gradle publish',
      'gradle clean publish',
      'gradle -- publish',
      'gradle :lib:publish',
      'gradle publishAllPublicationsToStagingRepository',
      'gradle pub',
      'gradle :lib:publ',
      'gradle pubToMavLoc',
      'gradle --frobnicate publish',
      'gradle --frobnicate x publish',
      'gradle test --tests x publish',
      './gradlew -qx test publish',
      './gradlew -Pversion=1 -xtest publish',
    ],
    quiet: [
      'gradle',
      'gradle -x publish build',
      'gradle -xpublish build',
      'gradle --exclude-task=publish build',
      'gradle --stacktrace -x publish build',
      'gradle -p publish build',
      'gradle -Ppublish=true build',
      'gradle test --tests publish',
      'gradle run --args publish',
      'gradle help --task publish',
      'gradle :publish:build',
      'gradle publicApiCheck',
      './gradlew --warning-mode publish build',
    ],
  },
  'cargo, twine, uv, poetry and gem': {
    publishes: [
      'cargo publish', 'cargo +nightly publish', 'cargo +nightly -C dir publish', 'cargo -Zx publish', 'cargo xtask publish', 'cargo --frobnicate x publish',
      'twine upload dist/x', 'twine --no-color upload dist/x', 'twine --frobnicate x upload dist/x', 'python3 -m twine --no-color upload dist/x',
      'uv publish', 'uv --directory app -q publish', 'uv --frobnicate x publish',
      'poetry publish', 'poetry -C app -n publish', 'poetry --frobnicate x publish',
      'gem push x.gem', 'gem pus x.gem', 'gem exec gem push x.gem', 'gem --frobnicate x push x.gem',
    ],
    quiet: [
      'cargo test publish', 'cargo +nightly run publish', 'cargo help publish', 'cargo -C publish build', 'twine check upload', 'uv run publish',
      'uv --project publish sync', 'poetry run publish', 'poetry -C publish install', 'gem install push', 'gem --config-file push list',
    ],
  },
};

describe.each(Object.entries(COMMANDS))('publishing with %s', (_program, { publishes, quiet }) => {
  it.each(publishes)('asks, and refuses under bypass: %s', (command) => {
    expect(inspect(command, 'auto'), 'decision').toMatchObject({ decision: 'ask', classId: 'package.publish' });
    expect(inspect(command, 'bypassPermissions'), 'decision under bypass').toMatchObject({ decision: 'deny', classId: 'package.publish' });
  });

  it.each(quiet)('leaves to the mode: %s', (command) => {
    expect(inspect(command, 'auto'), 'decision').toEqual({ decision: 'none' });
    expect(inspect(command, 'bypassPermissions'), 'decision under bypass').toEqual({ decision: 'none' });
  });
});

describe('commands that a package runner starts', () => {
  it.each([
    'npm exec -- git push', 'npm exec git push', 'npm exec git --tag x push', 'npm exec git --tag x -- push', 'npm exec gh -- pr merge 1', 'npm exec -c "git push"', 'npx git push', 'npx -y git push',
    'npx --frobnicate x git push', 'pnpm exec git push', 'pnpm dlx git push', 'pnpm git push', 'yarn exec git push', 'yarn dlx git push', 'yarn workspace app exec git push',
    'yarn workspace app git push',
  ])('gives the command its own class: %s', (command) => {
    const expected = command.includes('merge') ? 'github.approve' : command.includes('--frobnicate') ? 'package.publish' : 'git.push';
    expect(classes(command), 'classes').toContain(expected);
  });

  it('keeps the approval floor of a forced push, also behind an unknown option', () => {
    for (const command of ['npx git push --force', 'npx --frobnicate git push --force', 'npx --frobnicate x git push --force', 'npm exec --frobnicate x -- git push --force']) {
      expect(classifyBash(command), command).toContainEqual({ classId: 'git.push', hard: true });
    }
  });

  it.each(['npx "$TOOL" x', 'npm exec -- $TOOL', 'npx -c "$LINE"', 'pnpm exec "npm $X"', 'yarn dlx $TOOL', 'npm exec '.repeat(6) + 'true'])('asks for a command that cannot be read: %s', (command) => {
    expect(classes(command), 'classes').toEqual(['shell.opaque']);
  });
});

interface Place {
  /** The line up to the options. */
  readonly line: string;
  /** What publishes behind the options, and what does not although the publishing word is in it. */
  readonly publishes: string;
  readonly quiet: string;
  /** The word that publishes in this place. */
  readonly word: string;
  readonly values: string;
  readonly alone?: string;
}

const NPM = {
  values: `--access --audit-level --auth-type --before --ca --cafile --cache --cache-max --cache-min --call -c --cert --cidr --cpu --depth --diff
    --diff-dst-prefix --diff-src-prefix --diff-unified --editor --expect-result-count --fetch-retries --fetch-retry-factor
    --fetch-retry-maxtimeout --fetch-retry-mintimeout --fetch-timeout --git --globalconfig --heading --https-proxy --include
    --init-author-email --init-author-name --init-author-url --init-license --init-module --init-version --install-strategy --key --libc
    --local-address --location -L --lockfile-version --loglevel --logs-dir --logs-max --maxsockets --message -m --node-options --noproxy --omit
    --only --os --otp --pack-destination --package --prefix -C --preid --proxy --registry --replace-registry-host --save-prefix --sbom-format
    --sbom-type --scope --script-shell --searchexclude --searchlimit --searchopts --searchstaleness --shell --tag --tag-version-prefix --umask
    --user-agent --userconfig --viewer --workspace -w`,
  alone: `--all -a --allow-same-version --audit --bin-links --color --commit-hooks --description --dev --diff-ignore-all-space --diff-name-only
    --diff-no-prefix --diff-text --dry-run --engine-strict --force -f --foreground-scripts --format-package-lock --fund --git-tag-version
    --global -g --global-style --help -h --if-present --ignore-scripts --include-staged --include-workspace-root -iwr --install-links --json
    --legacy-bundling --legacy-peer-deps --link --long -l --no -n --offline --optional --package-lock --package-lock-only --parseable
    --prefer-dedupe --prefer-offline --prefer-online --production --progress --quiet -q --read-only --save -S --save-bundle -B --save-dev -D
    --save-exact -E --save-optional -O --save-peer --save-prod -P --shrinkwrap --sign-git-commit --sign-git-tag --silent -s --strict-peer-deps
    --strict-ssl --timing --unicode --update-notifier --verbose -d -dd --version -v --versions --workspaces -ws --workspaces-update --yes -y
    --no-audit --no-git-tag-version`,
};
const PNPM = {
  values: '--changed-files-ignore-pattern --dir -C --filter -F --filter-prod --loglevel --prefix --reporter --test-pattern -rF',
  alone: `--aggregate-output --bail --color --dev --dry-run --fail-if-no-match --fix-lockfile --force --frozen-lockfile --git-checks --global -g
    --help -h --if-present --ignore-scripts --ignore-workspace --include-workspace-root --interactive -i --json --latest -L --lockfile
    --lockfile-only --long --offline --optional --parallel --parseable --prefer-offline --prod --recursive -r --report-summary --reverse
    --save-dev -D --save-exact -E --save-optional -O --save-peer --save-prod -P --shamefully-hoist --shell-mode -c --side-effects-cache --silent
    -s --sort --stream --strict-peer-dependencies --version -v --workspace-root -w -rw --no-git-checks --no-bail`,
};
const YARN = {
  values: `--cache-folder --cwd --global-folder --https-proxy --link-folder --modules-folder --mutex --network-concurrency --network-timeout
    --preferred-cache-folder --proxy --registry --use-yarnrc`,
  alone: `--bin-links --binaries-only -B --check-cache --check-files --default-rc --dev -D --exact -E --flat --focus --force --frozen-lockfile --har
    --help -h --ignore-engines --ignore-optional --ignore-platform --ignore-scripts --ignore-workspace-root-check -W --immutable
    --immutable-cache --inline-builds --json --link-duplicates --lockfile --non-interactive --offline --optional -O --peer -P --prefer-offline
    --progress --pure-lockfile --silent -s --skip-integrity-check --strict-semver --tolerate-republish --top-level -T --update-checksums
    --verbose --version -v --no-lockfile`,
};
const DOCKER = {
  values: '--config --context -c --host -H --log-level -l --tlscacert --tlscert --tlskey -Dc',
  alone: '--debug -D --help -h --tls --tlsverify --version -v',
};
const COMPOSE = {
  values: '--ansi --env-file --file -f --parallel --profile --progress --project-directory --project-name -p --workdir',
  alone: '--all-resources --compatibility --dry-run --help -h --no-ansi --verbose --version -v',
};
const DOCKER_BUILD = {
  values: `--add-host --allow --annotation --attest --build-arg --build-context --builder --cache-from --cache-to --call --cgroup-parent
    --cpu-period --cpu-quota --cpu-shares -c --cpuset-cpus --cpuset-mems --file -f --iidfile --isolation --label --memory -m --memory-swap
    --metadata-file --network --no-cache-filter --output -o --platform --progress --secret --security-opt --set --shm-size --ssh --tag -t
    --target --ulimit --var -qt`,
  alone: `--check --compress --debug -D --disable-content-trust --force-rm --help -h --load --no-cache --pull --quiet -q --rm --squash
    --with-dependencies`,
};
const MAVEN = `--activate-profiles -P --builder -b --define -D --file -f --global-settings -gs --global-toolchains -gt --log-file -l --projects -pl
  --resume-from -rf --settings -s --threads -T --toolchains -t`;
const GRADLE = `--args --build-file -b --configuration --configuration-cache-problems --console --dependency --dependency-verification -F
  --exclude-task -x --gradle-user-home -g --include-build --init-script -I --max-workers --priority --project-cache-dir --project-dir -p
  --project-prop -P --settings-file -c --system-prop -D --task --tests --update-locks --warning-mode --write-verification-metadata -M`;

const PLACES: readonly Place[] = [
  { line: 'npm', publishes: 'publish', quiet: 'test publish', word: 'publish', ...NPM },
  { line: 'npm exec', publishes: 'npm publish', quiet: 'echo publish', word: 'publish', ...NPM },
  { line: 'npx', publishes: 'npm publish', quiet: 'echo publish', word: 'publish', ...NPM, values: `${NPM.values} -p` },
  { line: 'npm test', publishes: '--frobnicate publish', quiet: 'publish', word: 'publish', values: `${NPM.values} -t --testNamePattern --grep`, alone: `${NPM.alone} --bail --ci --coverage --run --runInBand --watch` },
  { line: 'pnpm', publishes: 'publish', quiet: 'test publish', word: 'publish', ...PNPM },
  { line: 'pnpm recursive', publishes: 'publish', quiet: 'test publish', word: 'publish', ...PNPM },
  { line: 'pnpm exec', publishes: 'npm publish', quiet: 'echo publish', word: 'publish', ...PNPM, values: `${PNPM.values} --resume-from --workspace-concurrency` },
  { line: 'pnpm dlx', publishes: 'npm publish', quiet: 'echo publish', word: 'publish', ...PNPM, values: `${PNPM.values} --package` },
  { line: 'yarn', publishes: 'npm publish', quiet: 'test publish', word: 'publish', ...YARN },
  { line: 'yarn workspace', publishes: 'app npm publish', quiet: 'app test publish', word: 'publish', ...YARN },
  {
    line: 'yarn workspaces foreach', publishes: 'npm publish', quiet: 'run publish', word: 'publish', values: '--exclude --from --include --jobs -j',
    alone: '--all -A -a --dry-run -n --help -h --interlaced -i --parallel -p --private --no-private --recursive -R --since --topological -t --topological-dev --verbose -v --worktree -W -Apt',
  },
  { line: 'yarn dlx', publishes: 'npm publish', quiet: 'echo publish', word: 'publish', values: '--package -p', alone: '--quiet -q' },
  { line: 'docker', publishes: 'push a/b', quiet: 'pull push', word: 'push', ...DOCKER },
  { line: 'docker', publishes: 'build --push .', quiet: 'build --load push', word: 'build', ...DOCKER },
  { line: 'docker compose', publishes: 'push web', quiet: 'pull push', word: 'push', ...COMPOSE },
  { line: 'docker buildx', publishes: 'build --push .', quiet: 'build --load push', word: 'push', values: '--builder', alone: '--debug -D --help -h' },
  { line: 'docker build', publishes: '--push .', quiet: 'push', word: '--push', ...DOCKER_BUILD },
  { line: 'docker buildx bake', publishes: '--push app', quiet: 'push', word: '--push', ...DOCKER_BUILD },
  { line: 'mvn', publishes: 'clean deploy', quiet: 'clean verify', word: 'deploy', values: MAVEN },
  { line: 'gradle', publishes: 'clean publish', quiet: 'clean build', word: 'publish', values: GRADLE },
  { line: 'cargo', publishes: 'publish', quiet: 'test publish', word: 'publish', values: '--color --config -C --features --manifest-path --package -p --target --target-dir -Z', alone: '--frozen --help -h --list --locked --offline --quiet -q --verbose -v -vv --version -V' },
  { line: 'twine', publishes: 'upload x', quiet: 'check upload', word: 'upload', values: '--config-file --repository -r --repository-url', alone: '--help -h --no-color --version' },
  { line: 'uv', publishes: 'publish', quiet: 'run publish', word: 'publish', values: '--cache-dir --color --config-file --directory --project', alone: '--help -h --native-tls --no-cache -n --no-config --no-progress --offline --quiet -q --verbose -v --version -V' },
  { line: 'poetry', publishes: 'publish', quiet: 'run publish', word: 'publish', values: '--directory -C --project -P', alone: '--ansi --help -h --no-ansi --no-cache --no-interaction -n --no-plugins --quiet -q --verbose -vvv --version -V' },
  { line: 'gem', publishes: 'push x.gem', quiet: 'install push', word: 'push', values: '--config-file', alone: '--backtrace --debug --help -h --norc --quiet -q --silent --verbose -V --version -v' },
];
const names = (text = ''): string[] => text.split(/\s+/).filter((name) => name !== '');
/** An option with its value as the next word, behind `=`, and for a single letter without anything between. */
const withValue = (option: string, value: string): string[] => [`${option} ${value}`, `${option}=${value}`, ...(/^-[^-]$/.test(option) ? [`${option}${value}`] : [])];

describe.each(PLACES)('options of $line before $publishes', ({ line, publishes, quiet, word, values, alone }) => {
  it('asks behind every option, with its value separate or attached', () => {
    for (const option of [...names(values).flatMap((name) => withValue(name, 'x')), ...names(alone)]) {
      expect(classes(`${line} ${option} ${publishes}`), `${line} ${option} ${publishes}`).toEqual(['package.publish']);
    }
  });

  it('knows which options take the next word, and which stand alone', () => {
    for (const option of names(values).flatMap((name) => withValue(name, word))) expect(classes(`${line} ${option} ${quiet}`), `${line} ${option} ${quiet}`).toEqual([]);
    for (const option of names(alone)) expect(classes(`${line} ${option} ${quiet}`), `${line} ${option} ${quiet}`).toEqual([]);
  });

  it('asks behind two options in either order', () => {
    const forms = [...names(values).map((name) => `${name} x`), ...names(alone)];
    forms.forEach((option, index) => {
      const other = forms[(index * 7 + 3) % forms.length]!;
      expect(classes(`${line} ${option} ${other} ${publishes}`), `${line} ${option} ${other} ${publishes}`).toEqual(['package.publish']);
    });
  });

  it('asks behind an unknown option, whether or not the next word is its value', () => {
    for (const option of ['--frobnicate', '--frobnicate=x', '--frobnicate x', '-@', '-@ x']) {
      expect(classes(`${line} ${option} ${publishes}`), `${line} ${option} ${publishes}`).toContain('package.publish');
    }
  });
});

describe('publishing on a long line', () => {
  it.each([
    ['unknown options', `npm ${'--x '.repeat(24_000)}test`],
    ['unknown options of a workspace', `yarn ${'--x workspace a '.repeat(6_000)}test`],
    ['nested package runners', `npm exec ${'--x npm exec '.repeat(7_000)}true`],
    ['separators', `npx --x ${'-- '.repeat(30_000)}`],
    ['tasks', `gradle ${':a:b'.repeat(20_000)}`],
  ])('reads %s without falling behind', (_what, command) => {
    const start = cpuMilliseconds();
    classifyBash(command);
    expect(cpuMilliseconds() - start, 'milliseconds of processor time').toBeLessThan(8_000);
  });
});


it.each(['prepare', 'branch'].flatMap((goal) => [`release:${goal}`, `release:${goal}@release`, `org.apache.maven.plugins:maven-release-plugin:${goal}`, `org.apache.maven.plugins:maven-release-plugin:3.0.1:${goal}`]))('treats Maven %s as a push with unknown options', (goal) => {
  for (const options of ['', '-B ', '-DpushChanges=false ', '-DdryRun=true ']) {
    const command = `mvn ${options}${goal}`;
    expect(classifyBash(command)).toContainEqual({ classId: 'git.push', hard: true });
    expect(inspect(command, 'auto')).toMatchObject({ classId: 'git.push', decision: 'ask' });
    expect(inspect(command, 'bypassPermissions')).toMatchObject({ classId: 'git.push', decision: 'deny' });
  }
});
it.each(['publishToMavenLocal', ':module:publishToMavenLocal'])('keeps Gradle %s quiet unless another task publishes', (task) => {
  expect(inspect(`gradle ${task}`, 'auto')).toEqual({ decision: 'none' });
  expect(inspect(`gradle ${task}`, 'bypassPermissions')).toEqual({ decision: 'none' });
  for (const tasks of [`${task} publish`, `publish ${task}`]) expect(inspect(`gradle ${tasks}`, 'auto')).toMatchObject({ classId: 'package.publish', decision: 'ask' });
});

it.each(['release:prepare release:perform', 'deploy release:branch'])('classifies both Maven publishing and remote pushes: %s', (goals) => {
  expect(classes(`mvn ${goals}`)).toEqual(expect.arrayContaining(['package.publish', 'git.push']));
});
it('keeps the Maven remote push floor when ordinary pushes are allowed', () => {
  expect(inspector.inspect({ hook_event_name: 'PreToolUse', session_id: 's1', permission_mode: 'auto', tool_name: 'Bash', tool_input: { command: 'mvn release:prepare' } }, { ...gate, outward: { 'git.push': 'allow' } })).toMatchObject({ classId: 'git.push', decision: 'ask' });
});
it('keeps an unknown test option followed by publish subject to approval', () => {
  expect(inspect('npm test --watchAll=false publish', 'auto')).toMatchObject({ classId: 'package.publish', decision: 'ask' });
  expect(inspect('npm test --watchAll=false publish', 'bypassPermissions')).toMatchObject({ classId: 'package.publish', decision: 'deny' });
});

it.each(['release', 'org.apache.maven.plugins:maven-release-plugin:3.3.1'])('classifies remote Maven release goals for %s', (plugin) => {
  for (const goal of ['prepare-with-pom', 'rollback']) expect(classifyBash(`mvn ${plugin}:${goal}`)).toContainEqual({ classId: 'git.push', hard: true });
  expect(classifyBash(`mvn ${plugin}:stage -DstagingRepository=repo`)).toContainEqual({ classId: 'package.publish' });
});
it.each(['publishMavenPublicationToMavenLocal', ':lib:publishJavaPublicationToMavenLocal'])('leaves local publication quiet: %s', (task) => {
  expect(classifyBash(`./gradlew ${task}`)).toEqual([]);
});
