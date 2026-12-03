# review-agent-coord

Start: 2026-12-03T23:06:00Z (`date -u`)
End: 2026-12-03T23:28:00Z (`date -u`, after the cleanup)

## What was done

Independent review of `docs/decisions/0050-agent-coordination-shared-resources-and-messages.md` and `docs/measurements/agent-coord.md`. No file in `app/` was changed and no test suite was run.

- The audit was checked against the code: `Caller`, `ToolSet`, `inToolSet`, `mcpExempt` and `CommandErrorCode` (`core/commands/types.ts`), `requireInScope` (`core/commands/scope.ts`), `NoticeDelivery` (`core/inbox/delivery/types.ts`: one planner, `enqueue` replaces a queued notice of the same record, `onDelivered`), `SessionStatus` and the session events (`core/session/types.ts`), the access actions and the CHECKs of the access migration (`core/access`), the inbox kind CHECK with `alert` (`core/inbox/inboxMigrations.ts`), the cap of 0037 (`core/agents/settings.ts`, `AgentsController.beginAppStarted`), `review.maxConcurrentChecks` (`core/review/settings.ts`), the prefix of `swarm_send` (`PersistentSwarmManager`), `untrustedBlock` and `quotedValue` (`core/swarm/manager/inputs.ts`), `buildSrtSettings` (`allowLocalBinding: true`, loopback hosts in `allowedDomains`), the module order of `main/modules.ts`, and the files the builder split names.
- The section references to 0022, 0037, 0040, 0042 and 0043 and the rates of 0042 (about 77 and about 32 build minutes per estimated day) were checked; the estimate sums add up.
- `claude --version` printed 2.1.336 and `srt --version` 0.0.83. `fs.statfsSync('/')` took 0.05 ms. The `ListAgents` tool of this review's own session listed the user's other local background sessions of unrelated projects, as M8 says; no names are recorded and no message was sent. `df -k` and `statfs` give the same available figure in KiB.
- The SQL of section 5.7 was run on `node:sqlite` (Node 22.22.3) with a stand-in `tree_nodes` table, before and after the changes below.

## Findings and changes

- Deadlock: the rank order rule with FIFO queues and no overtaking still let a holder of A wait for B behind a waiting request for A and B, which waits for that A; only the idle rule or the maximum hold ended it. Replaced by "no waiting while holding": a holder's request is granted at once or refused with `held`. Tests, mutations, the security table and the builder split follow.
- A request "that holds nothing yet and fits" was granted at once even with others waiting, which overtakes the queue; now granted at once only when no request waits for its resources.
- `AppLeases` under "the same rules" kept a queued request after an abort and needed a claim with no notice, so an app run that stopped could block a resource up to the outer offer limit. An offer to an app holder is now a grant, and an abort withdraws the request or ends the lease.
- A helper (C) killed with SIGKILL kept its lease until the session ended or the hold ran out: a heartbeat with the end reason `holder_lost` (also in the type and the CHECK now, so C needs no table rebuild).
- A holder that renews past the maximum while nobody waits: the expiry now moves at most `defaultHoldMinutes` ahead, so a new waiter is served within that time.
- `resource_release` on a queued or offered lease was not defined, and the log CHECK refused `released` without a grant: defined as a withdrawal, CHECK changed.
- The id CHECK tested the first character only (`aB`, `a_b`, `a b` accepted); tightened and run again.
- Module order: `coord` before `browser` could not read `agents` (the `app-agents` count) or `swarm` (the message scope), which come later; moved after `swarm` and before `review`.
- `replyTo` was subject to the sender scope, so a reply to a sender outside the replier's folder was refused; replies to a received message are now allowed.
- A notice typed into an idle session starts a turn, so senders could start turns at their rate; at most one message notice per session per 5 minutes.
- Container-provider sessions use Docker's disk without a booking in B; stated.
- M6 in the record: "about 9.8 GiB free" was 9,840,000 KiB, about 9.4 GiB; corrected.

## Not resolved

- The measurement note's "`statfs` 9.85 GiB available" does not match its own `df -k` figures (about 8.9 and 9.4 GiB); not re-measurable after the fact.

## Cleanup

The temporary directory `/tmp/agide-review-agent-coord` held the extracted SQL and two test scripts; it was removed at the end and its absence checked.
