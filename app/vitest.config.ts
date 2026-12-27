import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'vite';
import { defineConfig } from 'vitest/config';
import { makeWorkerDir, sweepDeadWorkerDirs } from './src/core/fixtures/workerDirs.ts';

export default defineConfig({
  // Electron Vite bundles modulePath entries for Node workers in the application build.
  plugins: [{
    name: 'node-worker-module-path',
    async configureServer() {
      // A killed run cannot remove its directory; the next run removes the directories of the runs that are gone.
      sweepDeadWorkerDirs();
      const dir = makeWorkerDir();
      process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
      await build({ configFile: false, logLevel: 'silent', build: {
        ssr: 'src/core/sessionrefs/quitScanWorker.ts', outDir: dir,
        rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } },
      } });
      process.env.AGIDE_TEST_QUIT_WORKER = join(dir, 'worker.cjs');
    },
    load(id) {
      if (id.endsWith('/quitScanWorker.ts?modulePath')) return 'export default process.env.AGIDE_TEST_QUIT_WORKER';
    },
  }],
  test: {
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ['src/core/isolation/refuseMassSignals.setup.ts'],
    include: ['src/core/**/*.test.ts', 'src/main/**/*.test.ts', 'src/shared/**/*.test.ts', 'src/renderer/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        '**/*.test.ts',
        '**/*.setup.ts',
        '**/*.d.ts',
        '**/fixtures/**',
        'src/core/session/FakeSessionService.ts',
        'src/core/session/launchTestKit.ts',
        'src/core/mcp/testHarness.ts',
        'src/core/tree/treeServiceContract.ts',
        'src/core/profile/profileContracts.ts',
        'src/core/isolation/isolationProviderContract.ts',
        // Test helpers of the srt and container tests; they run only where those runtimes exist.
        'src/core/isolation/ptyHarness.ts',
        'src/core/isolation/testRuntimes.ts',
        'src/core/blocks/blockRegistryContract.ts',
        'src/core/inbox/inboxServiceContract.ts',
        'src/core/inbox/askServiceContract.ts',
        'src/core/access/accessBrokerContract.ts',
        'src/core/notes/{noteServiceContract,markdownFactsContract}.ts',
        // Generators of crafted Markdown and the time-growth harness of the parser tests.
        'src/core/notes/{craftedMarkdown,markdownShapes,timeGrowth}.ts',
        'src/core/mounts/{mountServiceContract,nodeMountFixture}.ts',
        'src/core/hooks/hookEndpointContract.ts',
        'src/core/permissions/hookInspectorContract.ts',
        'src/core/permissions/policyBuilderContract.ts',
        'src/core/browser/observationServiceContract.ts',
        'src/core/browser/extensions/{extensionStoreContract,extensionInstallerContract}.ts',
        'src/core/browser/extensions/install/{browserFolderFixture,verifiedContentsFixture}.ts',
        'src/core/agents/agentStoreContract.ts',
        'src/core/coord/{leaseServiceContract,leaseStressContract,messageServiceContract,messageWalkContract,machineLocksContract,fakes}.ts',
        // Test support of the lease service and the lock directory.
        'src/core/coord/{leases/testing,lockdir/lockdirTestKit}.ts',
        // Test doubles, contracts and fixtures of the review ladder.
        'src/core/review/fakes/**',
        'src/core/review/base/baseChecksContract.ts',
        'src/core/review/manager/{reviewManagerContract,reviewDecisionContract,persistentRig}.ts',
        'src/core/review/reviewer/reviewerRuntimeContract.ts',
        'src/core/review/store/{changesetStoreContract,sqliteHarness}.ts',
        'src/core/review/capture/gitFixtures.ts',
        'src/core/review/rules/ruleFixtures.ts',
        // Test rig and fixtures of the profile setup.
        'src/core/setup/setupRig.ts',
        'src/core/setup/copy/copyFixtures.ts',
        'src/main/appForTests.ts',
        'src/main/modules/notesTestKit.ts',
        // The world, the tables and the readers of schemas and rows of the folder scope sweep.
        'src/main/modules/foreign{IdsWorld,IdsTable,IdsFakes,FieldSchema,FieldClasses,State}.ts',
        'src/core/quickbar/quickbarTestKit.ts',
        // Electron wiring of the appearance adapter; the end-to-end theme tests cover it.
        'src/main/appearanceIpc.ts',
        'src/renderer/testing/**',
        'src/renderer/panes/coord/testing/**',
        // The Monaco entry points that only the bundle loads (the chunk and its workers), and files of types and re-exports.
        'src/renderer/editor/{monacoModules,monacoWorkers,index,types}.ts',
      ],
      thresholds: {
        'src/core/**': { statements: 94, branches: 85, functions: 94, lines: 97 },
        'src/main/**': { statements: 81, branches: 68, functions: 78, lines: 84 },
        'src/main/modules/**': { statements: 83, branches: 68, functions: 81, lines: 86 },
        'src/main/modules/review.ts': { statements: 83, branches: 73, functions: 67, lines: 86 },
        'src/core/review/**': { statements: 95, branches: 88, functions: 95, lines: 98 },
        'src/core/swarm/**': { statements: 95, branches: 89, functions: 94, lines: 98 },
        'src/renderer/{dialogs,panes}/swarm/**': { statements: 97, branches: 92, functions: 95, lines: 97 },
        'src/renderer/panes/review/**': { statements: 95, branches: 83, functions: 96, lines: 97 },
        'src/shared/**': { statements: 98, functions: 98, lines: 98 },
        'src/renderer/ui/**': { statements: 92, branches: 82, functions: 92, lines: 94 },
        'src/core/browser/extensions/**': { statements: 99, branches: 97, functions: 99, lines: 99 },
        'src/core/browser/extensions/install/**': { statements: 99, branches: 98, functions: 99, lines: 99 },
        'src/core/browser/extensions/store/**': { statements: 98, branches: 96, functions: 99, lines: 99 },
        'src/core/browser/extensions/createExtensionHandlers.ts': { statements: 99, branches: 99, functions: 99, lines: 99 },
        'src/main/browser/extensions/**': { statements: 96, branches: 93, functions: 94, lines: 97 },
        'src/core/notes/**': { statements: 94, branches: 88, functions: 95, lines: 96 },
        'src/core/mounts/**': { statements: 95, branches: 90, functions: 97, lines: 96 },
        'src/core/coord/**': { statements: 96, branches: 90, functions: 98, lines: 99 },
        'src/core/coord/messages/**': { statements: 96, branches: 90, functions: 98, lines: 98 },
        'src/main/modules/coordFacts.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        'src/renderer/panes/{coord/**,settings/ResourcesSection.tsx,settings/resources/**,tree/LeaseChip.tsx}': { statements: 94, branches: 88, functions: 93, lines: 95 },
        'src/renderer/panes/notes/**': { statements: 93, branches: 82, functions: 96, lines: 95 },
        'src/renderer/panes/mounts/**': { statements: 95, branches: 88, functions: 95, lines: 98 },
        'src/renderer/editor/**': { statements: 97, branches: 93, functions: 94, lines: 98 },
        'src/renderer/panes/files/**': { statements: 95, branches: 90, functions: 92, lines: 98 },
        'src/renderer/panes/{inbox/ItemCardExtras.tsx,inbox/CaptureNoteAction.tsx,inbox/RestoreRemovedNotes.tsx,tasks/TaskNoteLinks.tsx,tree/SessionNoteLinks.tsx,tree/createLeaf.ts}': { statements: 97, branches: 93, functions: 99, lines: 99 },
        'src/renderer/panes/{browser/{ExtensionActions,extensionActionsApi}.ts*,browser/extensions/**,settings/ExtensionsSection.tsx,settings/extensions/**}': { statements: 99, branches: 96, functions: 99, lines: 99 },
        // Renderer files with logic that runs in Node or jsdom; the components without a unit test are covered by the end-to-end tests only.
        'src/renderer/{layout/{dockviewAdapter,hostModel,useLayoutState},panes/{tree/swarmMenu,treeModel,profileModel,useTreeNodes,useProfiles,TerminalPane,InboxPane},panes/inbox/{format,useInbox,ItemCard},panes/browser/{model,useBrowserTab,ObservationControl,ApprovalBar},dialogs/{newSession,NewTaskDialog,task/taskForm}}.{ts,tsx}': {
          statements: 95,
          branches: 89,
          functions: 91,
          lines: 96,
        },
      },
    },
  },
});
