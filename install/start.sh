#!/usr/bin/env bash
# ReelVault launcher (Linux/macOS) — part of the release archive.
# Keeps all state inside the archive folder by default:
#   ./data  (database, secrets, images, logs)   ./web  (web UI)
set -euo pipefail
# Keep data, database sidecars and backups owner-only by default.
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Optional overrides written by the installer (APP_HOST, APP_PORT, …):
if [ -f "$HERE/settings.env" ]; then
	. "$HERE/settings.env"
fi

# POSIX updates swap trees in-process before restarting. A crash mid-swap leaves
# SERVER_SWAP/WEB_SWAP markers in .previous/; recover the affected component before
# Bun or the database starts, so old files never run against a newly migrated DB.
for recover_component in server web; do
	case "$recover_component" in
		server) recover_marker=SERVER_SWAP ;;
		web) recover_marker=WEB_SWAP ;;
	esac
	if [ -f "$HERE/.previous/$recover_marker" ]; then
		if [ -f "$HERE/rollback.sh" ]; then
			echo "Recovering an interrupted ${recover_component} update from .previous/..." >&2
			bash "$HERE/rollback.sh" --recover "$recover_component"
		else
			echo "An update was interrupted and rollback.sh is missing; restore .previous/ manually." >&2
			exit 1
		fi
	fi
done

# A static ffmpeg/ffprobe pair dropped into ./bin (installer fallback) wins.
if [ -d "$HERE/bin" ]; then
	PATH="$HERE/bin:$PATH"
	export PATH
fi

# Point the server at the bundled pair unless the caller already chose one.
# A path saved in the admin UI still takes precedence (see server.config.ts).
if [ -z "${APP_FFMPEG_PATH:-}" ] && [ -x "$HERE/bin/ffmpeg" ]; then
	export APP_FFMPEG_PATH="$HERE/bin/ffmpeg"
fi
if [ -z "${APP_FFPROBE_PATH:-}" ] && [ -x "$HERE/bin/ffprobe" ]; then
	export APP_FFPROBE_PATH="$HERE/bin/ffprobe"
fi
# settings.env is sourced, so a value it sets is only a shell variable: it would
# be visible to the tests above (suppressing the bundled fallback) but never
# reach the Bun child. Export whatever path is in effect, empty included.
export APP_FFMPEG_PATH
export APP_FFPROBE_PATH

export ROOT_DIR="${ROOT_DIR:-$HERE/data}"
# The server resolves its installation from this root; a compiled executable
# cannot derive it from its own module path (Bun's virtual filesystem).
export REELVAULT_INSTALL_ROOT="${REELVAULT_INSTALL_ROOT:-$HERE}"
export APP_WEB_DIST="${APP_WEB_DIST:-$HERE/web}"
export APP_HOST="${APP_HOST:-127.0.0.1}"
export APP_PORT="${APP_PORT:-3030}"

# Memory-constrained hosts (RPi, small VPS): run Bun in small-heap mode. The
# server already scales its own caches down with installed RAM; --smol shrinks
# the JS heap too, trading a little throughput for a much lower RAM floor.
# Override with APP_BUN_FLAGS="" (disable) or APP_BUN_FLAGS="--smol" (force).
if [ -z "${APP_BUN_FLAGS:-}" ]; then
	total_kb=0
	if [ -r /proc/meminfo ]; then
		total_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
	elif [ "$(uname)" = "Darwin" ]; then
		total_kb=$(($(sysctl -n hw.memsize) / 1024))
	fi
	if [ "$total_kb" -gt 0 ] && [ "$total_kb" -lt $((3 * 1024 * 1024)) ]; then
		APP_BUN_FLAGS="--smol"
	fi
fi

mkdir -p "$ROOT_DIR"

# One explicit env file, anchored at this launcher directory. Bun would
# otherwise load .env from the caller's cwd for the server but from server/ for
# the admin commands below (bun run executes a script from its package root),
# so the same installation read different configuration depending on how it was
# invoked. Values here win over any .env Bun still finds; settings.env is read
# above. An install without .env loads none, never a stray one from the cwd.
if [ -f "$HERE/.env" ]; then
	ENV_FILE_ARGS=(--env-file="$HERE/.env")
else
	ENV_FILE_ARGS=(--no-env-file)
fi

# `start.sh <command> [args]` runs an administration command instead of the
# server: doctor, admin:reset-password <email>, db:backup, ... (package.json).
if [ $# -gt 0 ]; then
	cd "$HERE/server"
	PATH="$HERE/bun:$PATH" exec "$HERE/bun/bun" "${ENV_FILE_ARGS[@]}" run "$@"
fi

# $APP_BUN_FLAGS is intentionally unquoted: it expands to zero or more runtime flags.
exec "$HERE/bun/bun" ${APP_BUN_FLAGS:-} "${ENV_FILE_ARGS[@]}" run "$HERE/server/src/index.ts"
