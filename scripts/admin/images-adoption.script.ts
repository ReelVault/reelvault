/**
 * Recreate `images` rows for artwork left on disk by an earlier database:
 *
 *   bun scripts/admin/images-adoption.script.ts [--owner=<stableKey>] [--dry-run|--apply]
 *
 * `--dry-run` is the default and never writes a row. `--apply` creates rows for
 * blobs whose manifest entry still matches the file on disk.
 */

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { adoptImagesForOwner, scanImagesForAdoption } from "@/services/images/image-adoption.service";

const options = process.argv.slice(2);
const ownerStableKey = options.find((option) => option.startsWith("--owner="))?.slice("--owner=".length);
const apply = options.includes("--apply");
const dryRun = !apply;

try {
	await migrateWithBackup();
	const report = ownerStableKey ? await adoptImagesForOwner({ ownerStableKey, dryRun }) : await scanImagesForAdoption({ dryRun });
	console.log(JSON.stringify(report, null, 2));
} catch (error) {
	console.error(`Image adoption failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
} finally {
	databaseFactory.shutdown();
}
