#!/usr/bin/env bash
# ReelVault offline rollback (Linux/macOS) - part of the release archive.
#
# An update moves the replaced trees into .previous/ and extracts the new
# version over the live ones. When the new version does not come up, the
# rollback button lives in an API that never started: this script puts the
# previous trees back without a running server. It never touches data/.
#
# Usage, from the folder that holds start.sh:
#   ./rollback.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -f "$HERE/settings.env" ]; then
	. "$HERE/settings.env"
fi

ROOT_DIR="${ROOT_DIR:-$HERE/data}"
PREVIOUS_DIR="$HERE/.previous"
DISCARD_DIR="$HERE/.update-discard"

die() {
	echo "rollback: $*" >&2
	exit 1
}

[ -d "$PREVIOUS_DIR" ] || die "no .previous/ directory in $HERE - there is no previous version to roll back to"

# The running server keeps using the files this script moves, and its pid file
# is the one thing that survives a broken boot loop. `ps` is used instead of
# `kill -0`: signalling a live process of another user fails with EPERM, which
# must count as ALIVE (the server's own instance lock treats it the same way).
if [ -f "$ROOT_DIR/reelvault.pid" ]; then
	pid="$(cat "$ROOT_DIR/reelvault.pid" 2>/dev/null || true)"
	if [ -n "$pid" ] && ps -p "$pid" > /dev/null 2>&1; then
		die "the server process $pid is still running - stop it before rolling back"
	fi
fi

echo "==> Rollback of $HERE"
for marker in SERVER_VERSION WEB_VERSION; do
	if [ -f "$PREVIOUS_DIR/$marker" ]; then
		echo "    previous ${marker%_VERSION} version: $(cat "$PREVIOUS_DIR/$marker")"
	fi
done

mkdir -p "$DISCARD_DIR"
restored=0
# The same set an update moves aside: the server trees and the launchers. An
# interrupted swap can leave only a launcher in .previous/ and none live.
for name in server web bun bin start.sh start.bat; do
	[ -e "$PREVIOUS_DIR/$name" ] || continue
	if [ -e "$HERE/$name" ]; then
		# A unique name: moving a directory onto an existing one would nest it instead.
		mv "$HERE/$name" "$DISCARD_DIR/$name-$(date +%Y%m%d%H%M%S)-$$"
	fi
	mv "$PREVIOUS_DIR/$name" "$HERE/$name"
	echo "    restored $name"
	restored=$((restored + 1))
done
[ "$restored" -gt 0 ] || die "nothing to restore in $PREVIOUS_DIR"

echo "==> Restored $restored item(s); start the server again with ./start.sh"

# The database is deliberately left alone: an update migrates it before the
# rollback happens, so an older server can refuse to start on a newer schema.
# In that case restore the pre-update backup with the admin restore procedure.
if [ -d "$ROOT_DIR/backups" ]; then
	echo "    newest database backups (a pre-update backup is made by every update):"
	# sed reads all input, unlike head: under pipefail a SIGPIPE from ls would fail the script.
	ls -1t "$ROOT_DIR/backups" 2>/dev/null | sed -n '1,5p' | sed 's/^/      /'
fi
