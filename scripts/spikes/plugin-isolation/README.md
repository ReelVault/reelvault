# Plugin runtime isolation spike (WP C1)

Isolated, time-boxed proof of concept. It does **not** touch `src/plugins/**`,
the SDK contracts or the test suite.

```bash
cd reelvault
bun scripts/spikes/plugin-isolation/host.script.ts
```

The host spawns `guest.script.ts` as a Bun child with `Bun.spawn`, and the two
exchange newline-delimited JSON-RPC 2.0 messages over stdin/stdout.

- `http.fetch` — the guest may only name the host's own loopback target; the
  host performs the request under a deadline and refuses every other URL.
- `storage.get` / `storage.set` — the host owns the namespace, validates keys
  and value sizes, and never hands the guest a real filesystem path.
- `plugin.fanout` — eight concurrent host calls from one guest command.
- `plugin.refusedFetch` — a metadata-service URL is refused by the host's
  allowlist, proving the policy travels with the capability, not the guest.
- `plugin.hang` / `plugin.crash` — a never-settling call and a `process.exit(9)`,
  each followed by a fresh child to show host recovery.
- `plugin.probeGlobals` — reports whether the child still sees `fetch`,
  `process.env` and `Bun.spawn`. It still does, which is why the child process is
  a fault boundary, not a security boundary.

Results and the measurement method are in [MEASUREMENTS.md](./MEASUREMENTS.md).
The decision and the 1.4.0 fallback are in `docs/adr/0009-plugin-runtime.md`.
