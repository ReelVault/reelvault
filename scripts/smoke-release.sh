#!/usr/bin/env bash
# Smoke-boots one assembled server archive before it is published: unpack it,
# start it with a throwaway data root, wait for the liveness probe, stop it with
# SIGTERM and require a clean exit. The archive is what users run; the unit
# suite never boots it, so this is the only check that the assembled artifact
# (bundled Bun, production dependencies, launcher) actually starts.
#
# Usage: ./scripts/smoke-release.sh <archive.tar.gz> [expected-version]
#   SMOKE_PORT  HTTP port for the boot (default 31337).
#
# FFmpeg and FFprobe must be on PATH: the server refuses to boot without them.
set -euo pipefail

ARCHIVE="${1:?usage: smoke-release.sh <server archive.tar.gz> [expected version]}"
EXPECTED_VERSION="${2:-}"
[ -f "$ARCHIVE" ] || {
	echo "smoke: no such archive: $ARCHIVE" >&2
	exit 1
}
command -v curl >/dev/null || {
	echo "smoke: curl is required" >&2
	exit 1
}

WORK="$(mktemp -d)"
PORT="${SMOKE_PORT:-31337}"
PID=""

cleanup() {
	if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then kill -KILL "$PID" 2>/dev/null || true; fi
	rm -rf "$WORK"
}
trap cleanup EXIT

tar -xzf "$ARCHIVE" -C "$WORK"
APP="$WORK/ReelVault"
[ -x "$APP/start.sh" ] || {
	echo "smoke: start.sh is missing from the archive" >&2
	exit 1
}
bash -n "$APP/start.sh"

LOG="$WORK/server.log"
ROOT_DIR="$WORK/data" APP_HOST=127.0.0.1 APP_PORT="$PORT" "$APP/start.sh" >"$LOG" 2>&1 &
PID=$!

# First boot creates and migrates the database, so allow a minute and a half.
URL="http://127.0.0.1:$PORT/v1/health/live"
ready=""
for _ in $(seq 1 90); do
	if curl -fsS --max-time 2 "$URL" >/dev/null 2>&1; then
		ready=1
		break
	fi
	if ! kill -0 "$PID" 2>/dev/null; then break; fi
	sleep 1
done

if [ -z "$ready" ]; then
	echo "smoke: the server never answered $URL" >&2
	tail -n 100 "$LOG" >&2 || true
	exit 1
fi

if [ -n "$EXPECTED_VERSION" ]; then
	served="$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/v1/server" | grep -o "\"version\":\"[^\"]*\"" || true)"
	case "$served" in
		*"$EXPECTED_VERSION"*) ;;
		*)
			echo "smoke: /v1/server answered ${served:-nothing}, expected version $EXPECTED_VERSION" >&2
			tail -n 50 "$LOG" >&2
			exit 1
			;;
	esac
fi

kill -TERM "$PID"
for _ in $(seq 1 30); do
	if ! kill -0 "$PID" 2>/dev/null; then break; fi
	sleep 1
done
if kill -0 "$PID" 2>/dev/null; then
	echo "smoke: the server did not stop within 30s of SIGTERM" >&2
	tail -n 100 "$LOG" >&2
	exit 1
fi

status=0
wait "$PID" || status=$?
PID=""
if [ "$status" -ne 0 ]; then
	echo "smoke: the server exited $status after SIGTERM" >&2
	tail -n 100 "$LOG" >&2
	exit 1
fi

echo "smoke: the archive booted, answered health and shut down cleanly"
