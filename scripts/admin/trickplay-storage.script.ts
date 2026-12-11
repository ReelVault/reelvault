/**
 * Move trickplay previews between central storage and sidecar files next to videos:
 *
 *   bun run admin:trickplay-storage status
 *   bun run admin:trickplay-storage migrate --to=sidecar [--dry-run] [--library=<id>]
 *   bun run admin:trickplay-storage orphans [--confirm]
 *   bun run admin:trickplay-storage recover --from-backup=<path> [--dry-run] [--to=global|sidecar]
 *
 * `--dry-run` (the default for `orphans`) never changes a file or a row. A
 * running server keeps its caches until restart; stop it before a real move.
 * `recover` adopts generations written before the path-keyed layout; it maps
 * their old media file ids through a backup of the previous database and
 * without one reports every directory as unmapped instead of guessing.
 */

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { recoverLegacyTrickplayGenerations } from "@/services/trickplay/trickplay-legacy-recovery.service";
import {
	deleteOrphanTrickplayDirectories,
	migrateTrickplayStorage,
	reportTrickplayStorage,
} from "@/services/trickplay/trickplay-storage-migration.service";

const [command, ...options] = process.argv.slice(2);
const to = options.find((option) => option.startsWith("--to="))?.slice("--to=".length);
const libraryId = options.find((option) => option.startsWith("--library="))?.slice("--library=".length);
const orphanPath = options.find((option) => option.startsWith("--path="))?.slice("--path=".length);
const backupPath = options.find((option) => option.startsWith("--from-backup="))?.slice("--from-backup=".length);
const dryRun = options.includes("--dry-run");
const confirm = options.includes("--confirm");

function usage(): never {
	console.error(
		"Usage: bun run admin:trickplay-storage <status|migrate --to=global|sidecar [--dry-run] [--library=<id>]|orphans [--confirm] [--path=<dir>]|recover --from-backup=<path> [--dry-run] [--to=global|sidecar]>",
	);
	process.exit(1);
}

const target = to === "global" || to === "sidecar" ? to : undefined;
if (!(command && ["status", "migrate", "orphans", "recover"].includes(command))) usage();

try {
	await migrateWithBackup();
	if (command === "status") {
		console.log(JSON.stringify(await reportTrickplayStorage(), null, 2));
	} else if (command === "migrate") {
		if (!target) usage();
		console.log(JSON.stringify(await migrateTrickplayStorage({ to: target, libraryId, dryRun }), null, 2));
	} else if (command === "recover") {
		if (!target && to) usage();
		console.log(JSON.stringify(await recoverLegacyTrickplayGenerations({ backupPath, to: target ?? "global", dryRun }), null, 2));
		if (!backupPath) {
			console.error("Recovery needs --from-backup=<path>; the directories above stay unmapped and untouched.");
			process.exitCode = 1;
		}
	} else {
		console.log(
			JSON.stringify(
				await deleteOrphanTrickplayDirectories({ dryRun, confirm, onlyPaths: orphanPath ? [orphanPath] : undefined }),
				null,
				2,
			),
		);
	}
} catch (error) {
	console.error(`Trickplay storage command failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
} finally {
	databaseFactory.shutdown();
}
