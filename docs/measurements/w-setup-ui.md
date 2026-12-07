# Profile setup: renderer part (0052)

What the renderer builder made, measured and left open. The core, the module and the commands are in `w-setup.md`.

## What is built

| Part | Place |
|---|---|
| Shared store: one early `setup_status`, the events `setup.changed` and `setup.github_login` | `app/src/renderer/panes/setup/setupStore.ts`, `useSetupStart.ts` |
| Step view frame: title, state chip, summary, "Skip this step", "Check again"; a leaf of a step that the status does not list shows "Not needed for this profile" | `StepFrame.tsx`, `SetupStepView.tsx` |
| Step views | `LoginStep.tsx`, `GitStep.tsx`, `CopyStep.tsx` (with `CopyPreviewView.tsx`, `CopyResultView.tsx`), `GithubStep.tsx`, `SshStep.tsx` |
| Pure rules | `setupModel.ts`, `copyModel.ts`, `githubModel.ts` |
| Tree: icon, done mark, no entry in the add menus, no creation by command | `ui/icons.ts`, `tree/treeIcon.ts`, `tree/leafDecorations.tsx`, `tree/addMenu.ts`, `tree/createLeaf.ts` |
| Task start error dialog: "Set up GitHub" for `gh_not_signed_in` | `dialogs/NewTaskDialog.tsx`, `openSetupStep.ts`, `core/tasks/GhPullRequestReader.ts` |
| Title bar: the profile name is plain text | `layout/TitleBar.tsx`, `panes/ProfileIdentity.tsx` |
| Open on a setup reminder | `panes/inbox/ItemCard.tsx` (the "Open" button of every reminder with a linked node), `layout/showSurface.ts` and `layout/LayoutHost.tsx` (the surface host comes to the front) |
| Standing statements | `setupModel.ts` holds the three sentences; the login view shows the permission mode note, the ssh view shows the agent access sentence and the ssh and scp sentence, open or done |
| Links out of the source | `CopyPreviewView.tsx`, `copyModel.ts`: a section for the links of the preview, unticked by default, "Tick all that can be copied", a refused link disabled |
| Scripts | `scripts/lib/seedDefaultProfile.mjs` (a default profile that shares the login of the environment, used by `launchApp` of `lib/realClaude.mjs` and by `startApp` of the visual check), `scripts/lib/visual/phaseSetup.mjs` |
| Removed | `profile_setup_status` in `main/modules/profile.ts`; the popover in the title bar; the files of the old pane (`SetupPane.tsx`, `SetupPane.css`, `SetupPane.test.ts`) and its entry in `vitest.config.ts`. |

## First-start focus

`useSetupStart` in the title bar calls `startSetup` once. It subscribes to both events and calls `setup_status`, the call that makes the main process emit the held `ui.focus_node`. The tree subscriber expands the ancestors of the node before it selects it, since the setup folder is collapsed by the time the event arrives. Nothing else in the renderer calls `setup_status` at start.

## External addresses

The view calls `window.open(url, '_blank', 'noopener,noreferrer')`. The window open handler of the main process sends http and https addresses to the system browser. "Open GitHub" appears only when the address of the event is exactly `https://github.com/login/device` (scheme, host and path, no query, fragment or credentials); any other address shows as text.

## Measured

- Component, model and store tests run in jsdom over the fake backend; the hidden e2e specs run the built app with a stand-in `claude` (`e2e/fixtures/fake-claude-login.mjs`) and a stand-in `gh` (`e2e/fakeTools.ts`). The real `gh` and `claude` are never started.
- A profile with its own folders starts the CLI with a clean environment, so the stand-in cannot read the record path from the test. It records into the Claude folder of the profile.
- The visual check of the five step views in a hidden window showed the shared header, the state chip and the footer as designed. The copy view lists `~/.claude` of the user's home as a source with its path; the view reads no file in it before "Preview".

## Findings

- The Session layout has no host bound to `node.secondary`. `ui_open_to_side` sets only that node, so the terminal of the login does not appear beside the step view there. The login view checks the layout; without a side host it focuses the terminal with `ui_focus_node` and says where the step view is. The Pair layout shows both.
- `ui_focus_node` sets the focused node but does not change the front tab of a group. In the Session layout the inbox and the surface host are tabs of one group, so the focus command alone leaves the leaf in a background tab. The Open button of a reminder asks the layout host to bring the surface host to the front after the focus command; the other open buttons of the inbox only focus.
- `setup_open` takes a step. The task-start dialog calls `setup_open { step: 'github' }`, which recreates and focuses only that leaf and posts only that reminder; the answer carries `focusedNodeId`, and the status of the answer gives the leaf when it does not.
- The login view takes the newest session leaf of the setup folder that has not exited, so an older exited terminal does not hide a running one.
- A profile that shares the CLI login has no copy step. A leaf of a step that the status does not list shows no form, and its tree row carries a "Not needed" mark.
- `profile_set_git` raises no setup event, so the git view calls `refreshSetup` after it saves.
- Specs that start an app with `AGIDE_ROOT` and `--profile=default` run the start checks of an isolated profile. They use `fakeGhEnvironment` so that the real `gh` is never reached. `milestone3.spec.ts` seeds a default profile that shares the login of the environment, because it steers the stand-in through environment variables that an isolated profile does not pass.
- The scripts that start the app on an `AGIDE_ROOT` write such a profile before the start. A vitest file parses the written settings with the real schemas (`src/renderer/scripts/seedDefaultProfile.test.ts`).
- The stand-in `claude` of the visual check exits with 1 for `auth status` when it is logged out, as the setup check reads the exit code.

## Open

- The copy view reads `outsideLinks` of the preview and sends the ticked ids in `outsideLinks` of `setup_copy_apply`; it does not tie a ticked link to its item, so a ticked link of an item that is not ticked is left to the core to ignore.
