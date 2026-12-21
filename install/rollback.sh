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
#   ./rollback.sh --recover server|web   (start.sh, before launching Bun)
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

MODE="full"
COMPONENT=""
if [ "${1:-}" = "--recover" ]; then
	MODE="recover"
	COMPONENT="${2:-}"
	case "$COMPONENT" in
		server | web) ;;
		*) die "usage: rollback.sh --recover server|web" ;;
	esac
elif [ $# -gt 0 ]; then
	die "unknown argument: $1"
fi

[ -d "$PREVIOUS_DIR" ] || die "no .previous/ directory in $HERE - there is no previous version to roll back to"

read_json_version() {
	local file="$1"
	[ -f "$file" ] || return 0
	sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$file" | sed -n '1p'
}

print_linked_backup() {
	if [ -f "$PREVIOUS_DIR/SERVER_META.json" ]; then
		linked_backup="$(sed -n 's/.*"backupFileName":"\([^"]*\)".*/\1/p' "$PREVIOUS_DIR/SERVER_META.json" 2>/dev/null || true)"
		if [ -n "$linked_backup" ]; then
			echo "    pre-update database backup linked to this rollback: $linked_backup"
		fi
	fi
}

# Pre-launch recovery of one interrupted POSIX swap. Only the component whose
# swap marker is present is restored; a name missing live is always restored
# from the backup, and for an intact live set a stale backup whose version does
# not match the marker is discarded.
if [ "$MODE" = "recover" ]; then
	case "$COMPONENT" in
		server)
			version_marker=SERVER_VERSION
			meta_marker=SERVER_META.json
			swap_marker=SERVER_SWAP
			names="server bun bin start.sh start.bat"
			backup_version_file="$PREVIOUS_DIR/server/package.json"
			;;
		web)
			version_marker=WEB_VERSION
			meta_marker=WEB_META.json
			swap_marker=WEB_SWAP
			names="web"
			backup_version_file="$PREVIOUS_DIR/web/version.json"
			;;
	esac

	[ -f "$PREVIOUS_DIR/$swap_marker" ] || exit 0
	marker_version="$(cat "$PREVIOUS_DIR/$version_marker" 2>/dev/null || true)"
	backup_version="$(read_json_version "$backup_version_file")"
	# A name missing live can only come from this interrupted swap, and the
	# backup is then its only copy: restore it even when the marker is empty or
	# names another version (the markers are written without fsync, so a power
	# loss can leave them stale while the tree renames are durable). The version
	# match stays the tie-breaker for an intact live set, where it separates this
	# swap's backup from an earlier update's stale rollback point.
	live_missing=0
	for name in $names; do
		[ -e "$PREVIOUS_DIR/$name" ] || continue
		[ -e "$HERE/$name" ] || live_missing=1
	done
	stale_marker=0
	if [ -z "$marker_version" ] || [ -z "$backup_version" ] || [ "$backup_version" != "$marker_version" ]; then
		stale_marker=1
	fi
	if [ "$live_missing" -eq 0 ] && [ "$stale_marker" -eq 1 ]; then
		echo "rollback: discarding stale ${COMPONENT} swap marker (live files kept)" >&2
		mkdir -p "$DISCARD_DIR"
		for name in $names; do
			[ -e "$PREVIOUS_DIR/$name" ] || continue
			mv "$PREVIOUS_DIR/$name" "$DISCARD_DIR/$name-stale-$(date +%Y%m%d%H%M%S)-$$"
		done
		rm -f "$PREVIOUS_DIR/$version_marker" "$PREVIOUS_DIR/$meta_marker" "$PREVIOUS_DIR/$swap_marker"
		exit 0
	fi

	if [ "$COMPONENT" = "server" ]; then
		print_linked_backup
	fi
	mkdir -p "$DISCARD_DIR"
	restored=0
	for name in $names; do
		[ -e "$PREVIOUS_DIR/$name" ] || continue
		if [ -e "$HERE/$name" ]; then
			mv "$HERE/$name" "$DISCARD_DIR/$name-$(date +%Y%m%d%H%M%S)-$$-$restored"
		fi
		mv "$PREVIOUS_DIR/$name" "$HERE/$name"
		restored=$((restored + 1))
	done
	rm -f "$PREVIOUS_DIR/$version_marker" "$PREVIOUS_DIR/$meta_marker" "$PREVIOUS_DIR/$swap_marker"
	if [ "$restored" -eq 0 ]; then
		exit 0
	fi
	echo "==> Recovered interrupted ${COMPONENT} update ($restored item(s))"
	exit 0
fi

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
print_linked_backup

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

# Clear the rollback markers of every component whose trees were restored; a
# leftover swap marker would make the next boot think a swap was interrupted.
for marker in SERVER_VERSION WEB_VERSION SERVER_META.json WEB_META.json SERVER_SWAP WEB_SWAP; do
	rm -f "$PREVIOUS_DIR/$marker"
done

echo "==> Restored $restored item(s); start the server again with ./start.sh"

# The database is deliberately left alone: an update migrates it before the
# rollback happens, so an older server can refuse to start on a newer schema.
# In that case restore the pre-update backup with the admin restore procedure.
if [ -d "$ROOT_DIR/backups" ]; then
	echo "    newest database backups (a pre-update backup is made by every update):"
	# sed reads all input, unlike head: under pipefail a SIGPIPE from ls would fail the script.
	ls -1t "$ROOT_DIR/backups" 2>/dev/null | sed -n '1,5p' | sed 's/^/      /'
fi
