/**
 * Report and remove extracted subtitle renditions whose subtitle row is gone:
 *
 *   bun run admin:subtitle-cache orphans [--confirm]
 *
 * `orphans` is a dry run until `--confirm`: it lists the generated WebVTT files
 * in the central and sidecar cache roots and removes nothing. The video and the
 * external subtitle files are never part of the report.
 */

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { cleanupOrphanSubtitleCaches } from "@/modules/subtitles/files/subtitle-cache-cleanup.service";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";

const [command, ...options] = process.argv.slice(2);
const confirm = options.includes("--confirm");

function usage(): never {
	console.error("Usage: bun run admin:subtitle-cache orphans [--confirm]");
	process.exit(1);
}

if (command !== "orphans") usage();

try {
	await migrateWithBackup();
	console.log(JSON.stringify(await cleanupOrphanSubtitleCaches({ dryRun: !confirm }), null, 2));
} catch (error) {
	console.error(`Subtitle cache command failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
} finally {
	databaseFactory.shutdown();
}
