# agent-coord: design of record 0050 (agent coordination: shared resources and messages)

Start: 2026-12-03T22:48:13Z (`date -u`)
End: 2026-12-03T23:05:10Z (`date -u`, after the cleanup)

## What this run did

- Read the records the brief names (0022, 0037, 0041, 0043 in full, 0049 for the form, the headings and the parts of 0040 and 0044 that bear on coordination) and the contract code of c-m6: `core/commands/types.ts`, `core/commands/scope.ts`, `core/mcp/grants.ts`, `core/mcp/types.ts`, `core/session/types.ts`, `core/events/index.ts`, `core/inbox/types.ts` (the kinds and sources), `core/inbox/inboxMigrations.ts` (the CHECKs), `core/inbox/delivery/types.ts`, `core/access/types.ts` (exports), `core/swarm/manager/inputs.ts` and `callerView.ts` (the untrusted block), `core/agents` (the cap), `core/isolation/srtSettings.ts`, `main/modules.ts`. The work in progress of w-hooks, w-access, w-ask, w-tasks-ui and w-inbox-ui was not read and not touched.
- Measured what a confined agent and the app can reach and read (M1 to M8 below) and checked the proposed migration on `node:sqlite` (M9).
- Wrote `docs/decisions/0050-agent-coordination-shared-resources-and-messages.md` (status proposed). No other record, no file in `app/`, nothing committed.

What took long: the audit of how the existing pieces (the cap of 0037, `NoticeDelivery`, the access broker, the swarm's untrusted blocks, the folder scope) can carry leases and messages without a second planner or a second wait path. The first run of the reachability script reported every loopback case as a timeout: it used `spawnSync`, which blocked the event loop of the listener in the same process; the script was changed to an asynchronous spawn and run again (the results below are from the second run). `srt` also read `curl`'s `-m` as its own option until the command followed `--`.

## Facts verified, and how

Tools: srt 0.0.83 (`srt --version`), Node 22.22.3, Claude Code 2.1.336 (`claude --version`), macOS. Scripts in a temporary directory of this run, removed at the end.

| Id | Method | Result |
|---|---|---|
| M1 | A Node script started a TCP listener on `127.0.0.1:<random port>` and ran `srt -s <settings> -- node -e <client>` with the settings `buildSrtSettings` writes for a session: `allowPty`, `network.allowLocalBinding: true`, `allowedDomains` with `127.0.0.1` and `localhost`, writes allowed in the temporary directory | `OK agide-coord-ok`, exit 0: the sandboxed client connected and read the reply |
| M2 | The same client with `allowLocalBinding: false` and an empty `allowedDomains`; then with `allowedDomains: ['127.0.0.1:<port>']` | `ERR EPERM` both times |
| M3 | A Unix socket listener in the temporary directory; the client with the session settings; then with `network.allowUnixSockets: [<socket path>]` | `ERR EPERM`; then `OK agide-coord-ok` |
| M4 | `srt -s <session settings> -- /usr/bin/curl -s -m 3 --unix-socket <Docker Desktop socket> http://localhost/_ping`; the same `curl` on the host | exit 7 (could not connect) under srt; `OK`, exit 0 on the host |
| M5 | `srt -s <session settings> -- /bin/df -k /` | exit 0 with the volume's figures |
| M6 | `node -e` timing `fs.statfsSync('/')`; `/usr/bin/time -p docker system df` (twice, plain and `-v`); `df -k /` at the start and a minute later | `statfs` 0.031 ms, 9.85 GiB available; `docker system df` real 2.89 s and 1.38 s; Docker reported images 7.237 GB, containers 1.536 GB, local volumes 8.463 GB, build cache 484.4 MB; host available 9,360,000 KiB, then 9,840,000 KiB a minute later, while other builders worked |
| M7 | A Python script (`python3 -I`): a child process takes `fcntl.flock(LOCK_EX)` on a file; the parent tries `LOCK_EX \| LOCK_NB`; the parent sends SIGKILL to that child (by its own pid) and tries again | `second lock while held: refused (EWOULDBLOCK)`; `after SIGKILL of the holder: acquired in 0.0 ms` |
| M8 | The `ListAgents` tool of this run's own session (a subagent of a CLI 2.1.336 session) | it listed the user's other local background sessions of unrelated projects, each with a title, `bg`, `idle` and an age, as peers that `SendMessage` can reach. No message was sent; the titles are not recorded here |
| M9 | The SQL of 0050 section 5.7 on `node:sqlite` (Node 22.22.3) with a stand-in `tree_nodes` table and `PRAGMA foreign_keys = ON` | accepted: a counted disk resource, an exclusive resource in a folder, a released session lease, a lapsed queued ticket, a message, a reply, an unread delivery. Refused: an exclusive resource with a unit, an exclusive resource with a capacity, a counted resource without a unit, an id with an upper-case letter, a default hold above the maximum, a repeated rank, a measure that is not JSON, an app lease without a label, a session lease without a session, a lease released without a grant, an unknown end reason, a repeated sequence number, a body over 4,000 characters, an empty subject, a read delivery without a time, a delivery of an unknown message. Cascades: a resource goes with its folder, deliveries go with their message, a reply keeps its row with `reply_to` set to NULL. The review (label `review:agent-coord`) found that the first id CHECK accepted `aB`, `a_b` and `a b` (it tested the first character only), changed it, let `released` stand without a grant (a withdrawn queued or offered request), added the end reason `holder_lost`, and ran the changed SQL again: the ids above and `1a`, an empty id and one of 33 characters refused, `disk-home` accepted, a withdrawn request accepted, `idle` without a grant refused |

Facts taken from earlier notes and not re-measured: under srt, loopback connections go direct (srt sets `NO_PROXY`), which is why `allowedDomains` does not admit loopback without `allowLocalBinding` (`notes/probes-m3-isolation.md`); the CLI's Bash sandbox refuses loopback hooks without a loopback entry (P45, `notes/probes-m6-r21.md`); a container reaches the host's MCP endpoint as `host.docker.internal` with the grant's host header (0022, 0029); the CLI's cross-session messaging (`messaging_socket_path`, `crossSessionInbound`) from the docs only (`notes/swarm-orchestration.md`).

## Open questions

- P85: the CLI's cross-session channel in sessions that Agide launches (whether they bind the socket, list and are listed, a setting that refuses it, whether srt blocks it).
- P86: the helper command of 0050 section 5.12 under each provider; the CLI's Bash sandbox case depends on the loopback entry form that w-hooks decides.
- P87: whether the CLI's Bash sandbox reaches the Docker socket, and with which `allowUnixSockets` entry.
- P88: the background task facts of a PTY session on 2.1.336, for the idle rule.
- Whether Docker Desktop's disk image returns space to the host after images and volumes are removed.
- The questions for the user in 0050 section 13.

## Disk and cleanup

Free disk was 9.6 GiB at the start (`df -h /`) and no step wrote more than a few kilobytes. The temporary directory of this run held the scripts, a settings file, a Unix socket and a lock file; it was removed at the end and its absence checked.
