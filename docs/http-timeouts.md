# HTTP timeouts: why the app keeps 255 s and what the proxy must bound

This document records the timeout policy for TODO 4.11. It is an operator guide:
no application code changes with it. Paths are relative to the `reelvault/` repo root.

## Current application behavior

`src/index.ts` starts Elysia with `app.listen({ ..., idleTimeout: 255 })` — 255 seconds
is Bun's maximum. The comment at that call site gives the reason: the HLS playlist
endpoint may block server-side for up to ~60 s on slow storage while ffmpeg produces
the first manifest, and Bun's default 10 s idle timeout closed those sockets mid-request
as empty failed responses.

A short **global** app timeout is therefore unsafe today:

- `GET /v1/playback-sessions/:sessionId/playlist` may legitimately wait on ffmpeg.
  `src/api/routes/v1/playback-sessions.routes.ts` hands `request.signal` to
  `playlistService.get`; the wait is real work, not an idle connection.
- `GET /v1/playback-sessions/:sessionId/segments/:segment` waits on `segmentService.get`
  for the same first-segment work.
- `GET /v1/events/ws` is a long-lived WebSocket. The realtime service sends a server
  heartbeat every 30 s (`STALE_SWEEP_INTERVAL_MS` in `src/modules/realtime/realtime.constants.ts`),
  so a socket can be open for hours with only tiny control frames.
- Bun's server API in the current version exposes no per-request or per-route timeout.
  `idleTimeout` is one process-wide setting on `app.listen`; there is no hook where a
  route could shorten it for its own connection.

The 255 s value is the **last-resort bound**: it stops an upstream request from hanging
forever if no proxy is involved, but it also lets a slowloris client hold a Bun socket
for 255 s. The supported way to get a shorter bound is a reverse proxy, which terminates
the client connection before it reaches Bun.

## Recommended reverse-proxy policy

Two different waits need two different bounds:

| Path class                                              | Upstream read timeout | Why                                            |
| ------------------------------------------------------- | --------------------- | ---------------------------------------------- |
| Ordinary API under `/v1/` (except the paths below)      | `60s`                 | Requests answer in milliseconds to seconds     |
| `/v1/playback-sessions/*` (playlist and segment routes) | `3600s`               | First-segment generation can block ~60 s       |
| `/v1/events/ws` (WebSocket upgrade)                     | `3600s`               | Idle sockets are kept alive by 30 s heartbeats |

`3600s` is the value already in `nginx/reelvault.conf` for `/v1/`. It is kept unchanged
on the long paths so the split cannot shorten a legitimate HLS wait. In practice the
effective ceiling is still Bun's 255 s: a proxy timeout above 255 s never fires first.
The point of the split is the **short** value on ordinary routes, not a longer one on
HLS.

These timeouts are between two successive reads/writes, not deadlines for the whole
response. A segment stream that keeps producing bytes is unaffected by `3600s`.

### nginx

The bundled `nginx/reelvault.conf` now has three proxied API locations (plus `/api/`
and the static fallback). nginx picks the longest matching prefix (an exact `=` match
wins outright), so the specific paths keep the long timeout while `/v1/` gets the
short one. Copy the upgrade/header lines into every proxied location — they are
per-location and are not inherited.

Server-level slow-client bounds (recommended for any internet-facing deployment;
these are the directives that actually bound a slowloris client, because the client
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
255 s. Note that both client timeouts reset on every successful read: a client
sending one byte every 9 s still holds a slot with a 10 s body timeout, so pair them
with per-IP connection limits where that matters. An idle keep-alive connection is
bounded by `keepalive_timeout`.

**Not bounded:** a client that connects **directly** to Bun's port (port 3030 or
`APP_HOST` when it is not loopback-only) bypasses all proxy timeouts and still gets
255 s from `idleTimeout`. Keep the app bound to loopback behind the proxy; the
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
Repeat against the app port to observe the 255 s difference. `curl` can be used for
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

**3. No app-level unit test.** An app test cannot provide this verification in Bun
today: `idleTimeout` is passed once to `app.listen` in `src/index.ts`, Bun exposes no
per-request timeout to override from a route or test, and asserting the literal `255`
would prove nothing about socket behavior. The observable failure is a client socket
closing at a deadline, which only a process-level or proxy-level test can see. Verify
at the proxy boundary with the commands above.

## Code-change policy

There is no code change for TODO 4.11 in this task. Keep `idleTimeout: 255` and treat
it as the last-resort bound. The reverse-proxy policy above is the supported mechanism
for bounding slow clients and stalled upstream requests. If a later Bun version exposes
a per-request timeout, then — and only then — set a short timeout globally and a long
one on the playlist/segment routes (and the WebSocket route), add a real socket test,
and revisit this document.
