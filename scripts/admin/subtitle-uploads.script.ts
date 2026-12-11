/**
 * Report and adopt uploaded subtitle files left on disk by a fresh database:
 *
 *   bun run admin:subtitle-uploads status
 *   bun run admin:subtitle-uploads [--dry-run|--apply]
 *
 * Adoption is a dry run by default; neither mode copies bytes.
 * The subtitle id and file path recorded in each manifest are reused, so
 * existing content URLs keep working after the rows are recreated.
 */

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { adoptUploadedSubtitles, reportSubtitleUploads } from "@/services/subtitles/subtitle-upload-adoption.service";

const args = process.argv.slice(2);
const command = args.find((arg) => !arg.startsWith("--"));
const dryRun = !args.includes("--apply");

function usage(): never {
	console.error("Usage: bun run admin:subtitle-uploads <status | --dry-run | --apply>");
	process.exit(1);
}

if (command && command !== "status") usage();

try {
	await migrateWithBackup();
	if (command === "status") {
		console.log(JSON.stringify(await reportSubtitleUploads(), null, 2));
	} else {
		console.log(JSON.stringify(await adoptUploadedSubtitles({ dryRun }), null, 2));
	}
} catch (error) {
	console.error(`Subtitle upload command failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
} finally {
	databaseFactory.shutdown();
}
