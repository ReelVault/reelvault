# HTTP timeouts: the 30 s idle bound, the playlist extension and what the proxy must bound

This document records the server's timeout policy. It is an operator guide: paths are
relative to the `reelvault/` repo root.

## Current application behavior

`src/index.ts` starts Elysia with `app.listen({ ..., idleTimeout: 30 })` - a modest
global idle timeout so idle keep-alive sockets are reclaimed promptly. The HLS
playlist request is the one that may legitimately block server-side for ~60 s on slow
storage while ffmpeg produces the first manifest, so it raises its own request to
Bun's maximum of 255 s through `server.timeout(request, 255)`
(`src/api/utils/session-stream.utils.ts`).

- `GET /v1/playback-sessions/:sessionId/playlist` may legitimately wait on ffmpeg.
  `src/api/routes/v1/playback-sessions.routes.ts` hands `request.signal` to
  `playlistService.get`; the wait is real work, not an idle connection. It is the
  only request granted the 255 s bound.
- `GET /v1/playback-sessions/:sessionId/segments/:segment` waits on `segmentService.get`
  for the same first-segment work but keeps the global 30 s bound. Its configurable
  waits (`stream.initialSegmentTimeoutMs`, `seekSegmentTimeoutMs`,
  `recoverySegmentTimeoutMs`) can be raised to 120 s
  (`src/config/definitions/streaming.definitions.ts`); whether Bun cuts such a
  request at 30 s is unverified.
- `GET /v1/events/ws` is a long-lived WebSocket; see the heartbeat note below.

The 30 s value is the **last-resort bound** for ordinary requests: it stops an
upstream request from hanging forever if no proxy is involved, but it also lets a
slowloris client hold a Bun socket for 30 s (255 s on the playlist path). The
supported way to get a shorter bound is a reverse proxy, which terminates the client
connection before it reaches Bun.

### WebSocket idle vs heartbeat

The realtime service sends a heartbeat frame on every stale-sweep tick - one per
`STALE_SWEEP_INTERVAL_MS` (30 s, `src/modules/realtime/realtime.constants.ts`). A
delivered heartbeat is only a buffered write, not proof the peer is alive, and it
resets Bun's WebSocket idle timer (default `idleTimeout` 120 s with `sendPings`
on), so with a 30 s heartbeat the transport never reaps a half-open peer. A probe
with a shortened idle timeout confirmed it: with no application sends the socket
was closed at the inactivity timeout, while heartbeats shorter than the timeout
kept it open indefinitely. The stale sweep therefore reaps on **inbound**
silence: a connection that has sent no frame for `CLIENT_STALE_TIMEOUT_MS`
(60 s) is closed by the application. The official clients ping every 25 s
(`website/src/client/hooks/use-realtime.ts`, `app/src/common/features/realtime/heartbeat.ts`);
a receive-only client that sends nothing is reaped and has to reconnect. A proxy
keeps the long read timeout on `/v1/events/ws` (below) because the server still
writes a heartbeat every 30 s.

## Recommended reverse-proxy policy

Two different waits need two different bounds:

| Path class                                              | Upstream read timeout | Why                                            |
| ------------------------------------------------------- | --------------------- | ---------------------------------------------- |
| Ordinary API under `/v1/` (except the paths below)      | `60s`                 | Requests answer in milliseconds to seconds     |
| `/v1/playback-sessions/*` (playlist and segment routes) | `3600s`               | First-segment generation can block ~60 s       |
| `/v1/events/ws` (WebSocket upgrade)                     | `3600s`               | Idle sockets are kept alive by 30 s heartbeats |

`3600s` is the read timeout on the long paths in `nginx/reelvault.conf` -
`/v1/playback-sessions/` and `= /v1/events/ws`; ordinary `/v1/` requests get `60s`
there. It is kept unchanged on the long paths so the split cannot shorten a
legitimate HLS wait. In practice the upstream ceiling is Bun's own bound - 30 s for
ordinary requests, 255 s for the playlist - so a proxy timeout above those never fires
first. The point of the split is the **short** value on ordinary routes, not a longer
one on HLS.

These timeouts are between two successive reads/writes, not deadlines for the whole
response. A segment stream that keeps producing bytes is unaffected by `3600s`.

### nginx

The bundled `nginx/reelvault.conf` now has three proxied API locations (plus `/api/`
and the static fallback). nginx picks the longest matching prefix (an exact `=` match
wins outright), so the specific paths keep the long timeout while `/v1/` gets the
short one. Copy the upgrade/header lines into every proxied location — they are
per-location and are not inherited.

Server-level slow-client bounds (recommended for any internet-facing deployment;
these are the directives that bound a slowloris client, because the client
never reaches Bun's `idleTimeout`). The bundled config does not set them, so its
slow-client bound is nginx's 60 s default:

```nginx
client_header_timeout 15s;   # time to send the whole request header (default 60s)
client_body_timeout 15s;     # between successive body reads (default 60s)
keepalive_timeout 30s;       # idle keep-alive socket (default 75s)
```

Ordinary API routes:

```nginx
location /v1/ {
    proxy_pass http://reelvault_server;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 60s;   # stalled upstream, including wait for response head
    proxy_send_timeout 60s;   # between successive writes to the upstream
    proxy_buffering off;
}
```

Playback path — keep the previous long read timeout and `proxy_buffering off`:

```nginx
location /v1/playback-sessions/ {
    proxy_pass http://reelvault_server;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;
    proxy_buffering off;
}
```

Realtime path — without this exemption the short `/v1/` timeout would close idle
WebSockets after 60 s:

```nginx
location = /v1/events/ws {
    proxy_pass http://reelvault_server;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;
    proxy_buffering off;
}
```

The playback match is deliberately a prefix, not a regex over just `playlist` and
`segments`: sibling routes under `/v1/playback-sessions/` also get the long read
timeout, but a regex that fails to match a real HLS URL would cut off playback — the
one outcome this split must never cause. Those siblings are still authenticated and
rate-limited.

### Caddy

Caddy's `transport http` options are the equivalents of nginx's proxy timeouts:
`read_timeout` / `write_timeout` bound the next read from / write to the backend,
and `response_header_timeout` bounds the wait for response headers (default: no
timeout for all three). Client-side stall bounds go in the global `servers` block;
the per-route `timeouts` directive is experimental and is not used here.

```caddyfile
{
	servers {
		timeouts {
			read_header 15s
			read_body_idle 15s
			idle 30s
		}
	}
}

tv.example.com {
	@playback path /v1/playback-sessions/*
	handle @playback {
		reverse_proxy 127.0.0.1:3030 {
			transport http {
				response_header_timeout 3600s
				read_timeout 3600s
				write_timeout 60s
			}
		}
	}

	@events path /v1/events/ws
	handle @events {
		reverse_proxy 127.0.0.1:3030 {
			transport http {
				response_header_timeout 3600s
				read_timeout 3600s
				write_timeout 60s
			}
		}
	}

	handle {
		reverse_proxy 127.0.0.1:3030 {
			transport http {
				response_header_timeout 60s
				read_timeout 60s
				write_timeout 60s
			}
		}
	}
}
```

`handle` blocks are mutually exclusive and evaluated in order; put the specific
matchers before the catch-all. `read_body_idle` (not `read_body`) is used so a 50 MB
upload is bounded by stalls, not by total transfer time.

The generated snippets in `src/services/admin/remote-access.service.ts` use one
`proxy_read_timeout 120s` for every path and no client-side timeout. They are a
minimal example for a first setup, not the split policy described here.

## What this bounds, and what it does not

**Bounded through the proxy:** a client that opens a socket and sends no bytes, or
trickles request headers, is closed after `client_header_timeout` (15 s with the
recommended setting, nginx's 60 s default). A client that stalls mid-body is closed
after `client_body_timeout` between reads. An upstream that accepts a request and
never answers holds a proxy worker for 60 s on an ordinary route instead of Bun's
30 s. Both client timeouts reset on every successful read: a client
sending one byte every 9 s still holds a slot with a 10 s body timeout, so pair them
with per-IP connection limits where that matters. An idle keep-alive connection is
bounded by `keepalive_timeout`.

**Not bounded:** a client that connects **directly** to Bun's port (port 3030 or
`APP_HOST` when it is not loopback-only) bypasses all proxy timeouts and still gets
30 s from `idleTimeout` (255 s on the playlist path). Keep the app bound to loopback behind the proxy; the
remote-access snippet sets `APP_HOST=127.0.0.1` for this reason. The long playback and
WebSocket paths also keep a long upstream bound by design: an authenticated client
that stalls on one of those paths can hold a proxy slot much longer than 60 s, which
is why they are authenticated and rate-limited. No proxy timeout is a hard deadline
on a response that keeps making progress.

## How to verify

Run these against the proxy host, not directly against the app port.

**1. Half-open socket / slow header (nginx).** Open a connection through the proxy,
send an incomplete request, then go silent:

```sh
(printf 'GET /v1/health HTTP/1.1\r\nHost: tv.example.com\r\n'; sleep 120) \
  | nc -v tv.example.com 80
```

Expect the connection to close after roughly `client_header_timeout` (about 15 s with
the recommended setting) and a `408` if any header bytes were sent. Sending no bytes
at all (`nc -v tv.example.com 80` and waiting) closes silently at the same timeout.
Repeat against the app port to observe the 30 s difference. `curl` can be used for
the same check with an artificially slow body, but it must actually stall —
`curl --limit-rate 1` trickles continuously and will not trip a between-reads timeout.

**2. A real 60 s playlist wait.** Use a session whose first segments are not cached
(cold storage or a freshly started ffmpeg), then time the playlist request:

```sh
curl -o /dev/null -sS -w 'status=%{http_code} time=%{time_total}s\n' \
  'https://tv.example.com/v1/playback-sessions/<sessionId>/playlist'
```

Expect `status=200` and a `time_total` of about 60 s, with a non-empty HLS manifest —
not a 504 or an empty response. For a negative control, temporarily set the playback
location's `proxy_read_timeout` to `60s`, reload, and confirm the same request fails;
restore it afterwards. The segment route can be checked the same way against a cold
`.../segments/<name>` URL.

**3. No in-process app test.** `idleTimeout` is passed once to `app.listen` in
`src/index.ts`, and the playlist's per-request extension goes through the Bun server
object, which the in-process `app.handle()` path does not have. Asserting the literal
constants would prove nothing about socket behavior: the observable failure is a
client socket closing at a deadline, which only a process-level or proxy-level test
can see. Verify at the proxy boundary with the commands above.

## Code-change policy

The current split is intentional: a 30 s global `idleTimeout`, a 255 s per-request
extension on the playlist only, and the global bound on the segment and WebSocket
routes. Keep it that way. If a reproduction shows the 30 s bound cutting a legitimate
segment or WebSocket wait, extend that request the same way the playlist does (with the
measured reproduction in the change), not by raising the global bound. The
reverse-proxy policy above remains the supported mechanism for bounding slow clients
and stalled upstream requests.
