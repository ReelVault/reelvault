# C1 spike measurements — Linux only

Command: `bun scripts/spikes/plugin-isolation/host.script.ts` (five consecutive
runs, Bun 1.4.5, x86_64 Linux, kernel 7.3.6). Each run performs 3 warm-up
calls, 20 measured `http.fetch` → `storage.set` → `storage.get` round trips,
5 eight-call fan-outs, one timeout, one crash and one recovery spawn.

| Metric                         | Observed                                                         | Notes                                                                                                           |
| ------------------------------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Child startup → `plugin.ready` | 7.7–9.6 ms typical; one 153.8 ms outlier                         | Includes `Bun.spawn`, module import and first message. Outlier on a loaded machine; not a cold-start benchmark. |
| Host call round trip, p50      | 0.19–0.61 ms                                                     | Full loop: host → guest → host `http.fetch` → guest → host storage → guest → host.                              |
| Host call round trip, p95      | 0.27–3.11 ms typical; one 53.1 ms outlier                        | Scheduler and host-load sensitive.                                                                              |
| 8-call fan-out, median         | 0.26–0.48 ms typical; one 8.16 ms outlier                        | Concurrent host calls; the same single NDJSON pipe carries all replies.                                         |
| Host RSS at exit               | 41.6–43.7 MB                                                     | Includes Bun runtime, local HTTP server and the spike host.                                                     |
| Guest RSS                      | 37.6–38.8 MB                                                     | Per child. Nine isolated plugins would add roughly 340–350 MB before their own data.                            |
| Timeout                        | `host.call.timeout` after 2 000 ms                               | Pending host call refuses; host remains alive.                                                                  |
| Crash                          | child `exit(9)`; pending call refuses with `host.plugin.crashed` | Host survives, a fresh child answers `plugin.ping`.                                                             |
| Host-enforced refusal          | metadata URL → `host.http.host_not_allowed`                      | The allowlist lives in the host; the guest cannot opt out.                                                      |
| Guest globals                  | `fetch`, `process.env`, `Bun.spawn` all reachable                | Process isolation alone grants full process privileges.                                                         |

**Method limits.** These are spike observations, not benchmark-gate numbers:
no cache-off control, no repeated machine-isolated runs, no CPU pinning, and
the HTTP target is an in-process loopback server. The per-call path is cheap,
but the results do not measure real plugin handlers, provider network fan-out
or Elysia route latency. Memory is `process.memoryUsage().rss` and includes the
Bun baseline.

**Unverified:** macOS and Windows (spawn flags, pipe framing, signal/exit-code
semantics and bundle layout), and Docker (available process slots, seccomp and
memory limits). No OS-level sandbox (`landlock`, `seccomp`, `sandbox-exec`,
AppContainer) was applied in this spike.
