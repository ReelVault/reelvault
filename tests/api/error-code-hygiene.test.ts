import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SOURCE_ROOT = join(import.meta.dir, "..", "..", "src");
const BARE_ERROR = /\bnew Error\s*\(/g;

/**
 * Every remaining bare `new Error` in a shipped module, with the reason it is
 * not a user-visible failure. Each allowance names a swallowed abort, a log
 * argument, a `cause` behind a coded DomainError, or an internal sentinel —
 * never a public operation's failure code. Adding a bare Error anywhere else
 * fails this test.
 */
const ALLOWANCES: Record<string, { count: number; reason: string }> = {
	// A timed-out dedup follower runs its own handler; both errors are caught in waitForLeader.
	"api/middleware/http/request-dedup.middleware.ts": { count: 3, reason: "caught dedup-sweep, wait-timeout and missing-response signals" },
	// Import-time invariant on statically authored setting definitions; not a runtime operation.
	"config/system-settings.utils.ts": { count: 1, reason: "import-time settings-definition invariant" },
	// Abort fallback when the caller's signal carries no reason.
	"integrations/ffprobe/ffprobe.builder.ts": { count: 1, reason: "abort fallback when the signal carries no reason" },
	// Log arguments: extraction returns null and the caller serves no subtitle.
	"modules/subtitles/extract/subtitle-extractor.service.ts": { count: 1, reason: "logger argument, not thrown" },
	// Abort fallback when the linked signal carries no reason.
	"modules/trickplay/trickplay.service.ts": { count: 1, reason: "abort fallback when the signal carries no reason" },
	// Log arguments: ffmpeg stderr is attached to a diagnostic, never to a response.
	"plugins/capabilities/plugin.ffmpeg.ts": { count: 2, reason: "logger arguments, not thrown" },
	// Internal URL-shape sentinel, caught immediately and wrapped as plugin.host_invalid.
	"plugins/lifecycle/manifest/manifest-v2.validator.ts": { count: 1, reason: "caught validator sentinel" },
	// Internal invariant: callers pass a non-empty staging list.
	"plugins/lifecycle/plugin.installer.ts": { count: 1, reason: "internal invariant on the non-empty staging list" },
	// `cause` values of coded DomainErrors; diagnostics never sends the cause text.
	"services/admin/admin-diagnostics/builder.service.ts": { count: 2, reason: "causes of coded DomainErrors" },
	// `cause` values of coded backup-target DomainErrors.
	"services/admin/database/backup-targets/s3-target.adapter.ts": { count: 1, reason: "cause of a coded DomainError" },
	"services/admin/database/backup-targets/sftp-target.adapter.ts": { count: 1, reason: "cause of a coded DomainError" },
	// A non-Error throw from one admin is rethrown after every other admin is tried.
	"services/notifications/delivery/notification-fanout.service.ts": { count: 1, reason: "exotic throw normalization, never a response" },
	// Abort fallbacks in bounded filesystem/promise primitives; callers map them to domain codes.
	"utils/async/promise.utils.ts": { count: 6, reason: "abort fallbacks in shared promise primitives" },
	"utils/filesystem/directory.utils.ts": { count: 1, reason: "abort fallback in a bounded directory read" },
	// Internal worker/promise failures normalized or logged before a coded artifact/result is produced.
	"integrations/drizzle-orm/database-maintenance.manager.ts": {
		count: 1,
		reason: "maintenance worker error event propagated to its caller",
	},
	"integrations/drizzle-orm/database-read-connection.utils.ts": { count: 1, reason: "startup pragma invariant on the read connection" },
	"plugins/runtime/worker/plugin-worker.adapter.ts": { count: 2, reason: "internal worker bridge direction/error normalization" },
	"plugins/runtime/worker/plugin-worker.errors.ts": { count: 1, reason: "deserialized worker failure recreated as an Error" },
	"plugins/runtime/worker/plugin-worker.utils.ts": { count: 4, reason: "internal worker bridge protocol invariants" },
	"repositories/users/discover/recommendation-census.store.ts": {
		count: 2,
		reason: "census warm worker failures propagated to its caller",
	},
	"repositories/users/watched-history/analytics-worker.runner.ts": {
		count: 10,
		reason: "analytics worker protocol failures normalized into coded diagnostics",
	},
	"services/users/discover/discover-snapshot.store.ts": { count: 2, reason: "snapshot read worker timeout/failure state" },
	"utils/crypto/password-hash.utils.ts": { count: 1, reason: "malformed stored password hash invariant" },
	// Log argument: terminalization returned failed outcomes without throwing.
	"workers/core/worker-terminal.writer.ts": { count: 1, reason: "logger argument, not thrown" },
};

function sourceFiles(directory: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...sourceFiles(path));
		} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
			files.push(path);
		}
	}

	return files;
}

function bareErrorCounts(): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const file of sourceFiles(SOURCE_ROOT)) {
		const matches = readFileSync(file, "utf8").match(BARE_ERROR);
		if (matches) counts[relative(SOURCE_ROOT, file).split(sep).join("/")] = matches.length;
	}

	return counts;
}

test("ships a bare Error only where an allowlisted internal path owns it", () => {
	const allowedCounts: Record<string, number> = {};
	for (const [file, allowance] of Object.entries(ALLOWANCES)) allowedCounts[file] = allowance.count;

	expect(bareErrorCounts()).toEqual(allowedCounts);
});
