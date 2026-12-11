/**
 * Adopt user data from a validated manifest into a database reset:
 *
 *   bun scripts/admin/user-data-adoption.script.ts --manifest=<path> [--apply] [--actor=<userId>]
 *
 * A dry run is the default and writes nothing. `--apply` writes only the rows the planner
 * prepared, one transaction per target profile, and audits the run under `--actor`. Every
 * owner and profile mapping comes from the manifest; no email or profile name is inferred.
 */

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { parseAdoptionManifest } from "@/services/admin/users/user-data-adoption/user-data-adoption.manifest";
import { adoptUserData } from "@/services/admin/users/user-data-adoption/user-data-adoption.service";

function usage(): never {
	console.error("Usage: bun scripts/admin/user-data-adoption.script.ts --manifest=<path> [--apply] [--actor=<userId>]");
	process.exit(1);
}

const options = process.argv.slice(2);
const manifestPath = options.find((option) => option.startsWith("--manifest="))?.slice("--manifest=".length);
const actorUserId = options.find((option) => option.startsWith("--actor="))?.slice("--actor=".length);
const apply = options.includes("--apply");
if (!manifestPath) usage();

try {
	await migrateWithBackup();
	const manifest = parseAdoptionManifest(await Bun.file(manifestPath).text());
	console.log(JSON.stringify(await adoptUserData({ manifest, dryRun: !apply, actorUserId }), null, 2));
} catch (error) {
	console.error(`User data adoption failed: ${error instanceof Error ? error.message : String(error)}`);
	// Keep the finally block reachable so the database closes even on a failed run.
	process.exitCode = 1;
} finally {
	databaseFactory.shutdown();
}
