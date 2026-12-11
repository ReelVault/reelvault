/**
 * Rebuild completed download rows from manifests left on disk after a database reset:
 *
 *   bun run admin:downloads-adoption                         (dry run, default)
 *   bun run admin:downloads-adoption --apply --profile=<id>
 *
 * The profile must be supplied explicitly: a manifest records who made the
 * artifact, but that record is information, not proof of ownership. The dry run
 * reports every artifact with a stable code and writes nothing.
 */

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { adoptDownloads } from "@/services/downloads/download-adoption.service";

const options = process.argv.slice(2);
const profileId = options.find((option) => option.startsWith("--profile="))?.slice("--profile=".length);
const dryRun = !options.includes("--apply");

try {
	await migrateWithBackup();
	console.log(JSON.stringify(await adoptDownloads({ dryRun, profileId }), null, 2));
} catch (error) {
	console.error(`Download adoption failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
} finally {
	databaseFactory.shutdown();
}
