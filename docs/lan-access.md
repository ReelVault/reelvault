# LAN access: run on a PC, reach it from a TV or phone

This page covers the one path that keeps a server on a desktop and opens it from another device on the same network: a TV browser or the app. It also covers LAN discovery, the ports involved, and Docker. Every default below is read from the code; the paths are relative to the `reelvault/` repo root.

## Ports

| Port      | Protocol | Setting          | Default | Used for                          |
| --------- | -------- | ---------------- | ------- | --------------------------------- |
| HTTP      | TCP      | `APP_PORT`       | `3030`  | the web UI, the API and the app   |
| Discovery | UDP      | `discovery.port` | `7878`  | answering the LAN discovery probe |

`discovery.port` accepts 1024 to 65535 and needs a restart when it changes. `discovery.enabled` defaults to `true` and also needs a restart (`src/config/definitions/discovery.definitions.ts`).

## Run on a PC

1. Start the server with the LAN address opened. The launchers bind to loopback by default (`install/start.sh` and `install/start.bat` set `APP_HOST=127.0.0.1`), so a device on the network cannot reach it until you change that:

   ```bash
   APP_HOST=0.0.0.0 ./start.sh          # Linux and macOS, from the release archive
   ```

   On Windows, set `APP_HOST=0.0.0.0` before running `start.bat`. The installer may write `APP_HOST` and `APP_PORT` into `settings.env` next to the launcher, which the launcher reads first (`install/start.sh`).

   The server's own default differs from the launcher: outside `NODE_ENV=production` it binds `0.0.0.0` (`src/config/server/server.constants.ts`).

2. The launcher serves the web UI from `./web` on the same port (`APP_WEB_DIST`). Find the PC's LAN address (`ipconfig` on Windows, `ip addr` on Linux, `ifconfig` on macOS).

3. On the TV, open `http://<LAN-IP>:3030` in its browser. In the app, enter the same base URL as the server address. Change `3030` if you set `APP_PORT`.

4. Allow inbound traffic on the PC's firewall for TCP `APP_PORT` (3030) and UDP `discovery.port` (7878). Without the UDP rule, devices that rely on discovery will not find the server; typing the URL still works.

5. First-run setup: with `SETUP_TOKEN_ENABLED` at its default `false`, the first administrator can be created only from a loopback address on this PC (for example in a browser on the PC itself). To create it from another device on the LAN, set `SETUP_TOKEN_ENABLED=true` first and use the token, before the server is reachable from outside (`docs/security.md`). While setup is incomplete and no `APP_PUBLIC_URL` is set, `GET /setup` advertises every non-loopback IPv4 and IPv6 interface address with its family and interface label (`lanEndpoints`, and the same URLs in `lanAddresses`), so the wizard shows reachable addresses for containers, VPNs and physical adapters alike. That address list and the setup status are public by design; complete setup or set a public URL to stop exposing it.

   A clean install can also restore an existing backup before creating an administrator: `POST /setup/restore` validates a backup from the backups folder and queues a restore that skips the wizard after the restart. It uses the same setup token/loopback rule as `POST /setup` (`docs/update-recovery.md`).

### Host names and origins

- IP literals, `localhost` and the host of `APP_PUBLIC_URL` always pass the Host check.
- `network.allowedHosts` is empty by default, which keeps the check off. Once it lists names, a request under any other host name is refused with status 421 and `network.host_not_allowed`, so add the name you use on the LAN (for example a local DNS name) before relying on it.
- The web UI served from the same port is same-origin, and same-origin requests on loopback, local-network or configured host names are always accepted.
- `network.trustLocalNetworks` defaults to `false`. It only governs credentialed cross-origin access from browsers on private addresses and `.lan` or `.local` names. For a separately hosted web UI on the LAN, prefer listing that UI's exact origin in `network.allowedOrigins` (or `APP_ALLOWED_ORIGINS`), for example `http://192.168.1.20:8080`; that grants credentialed access to that one origin. Turn `trustLocalNetworks` on only when every host on the LAN must be trusted.

## LAN discovery

The server answers a discovery probe on UDP `discovery.port`:

- The probe is the exact datagram `REELVAULT_DISCOVER_V1`. Any other packet gets no reply.
- Only senders on loopback, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` or `127.0.0.0/8` get a reply.
- The reply is a small JSON object with an instance id that survives restarts and the address a client should use. Clients also accept replies from older servers that carry the server name, version and API contract version.
- The address is `APP_PUBLIC_URL` when it is set. Otherwise it is the bind host, or, when the server binds to a wildcard address, the interface that shares the sender's subnet; `APP_SECURE=true` makes those derived addresses `https://`.
- A server bound only to loopback, with no `APP_PUBLIC_URL`, does not start the listener. It logs that discovery is off.
- Budgets: at most 5 replies per sender address in 10 seconds, and at most 20 replies per second across all senders.

### Docker

The probe is a LAN broadcast, and it does not cross Docker's default bridge network. A container on the bridge does not see the probe, so discovery fails unless you do one of these:

- Publish the discovery port as UDP and the HTTP port as TCP, for example `-p 7878:7878/udp -p 3030:3030`. The container's `discovery.port` must match the published port.
- Or use host networking (`--network host`), which puts the container on the PC's own interfaces.

Set `APP_PUBLIC_URL` to the PC's LAN URL (for example `http://192.168.1.20:3030`) in either case. Without it, a wildcard bind advertises the container's own interface address, which the TV cannot reach. With it, the reply advertises the URL you set.

Discovery is a convenience and its replies are unauthenticated advisory data — any device on the
LAN can announce an address. Clients never auto-trust a discovered URL; the operator confirms the
server before connecting, and every client also accepts a URL typed by hand.
