/**
 * Database maintenance from the command line (stop the server first for `vacuum`):
 *
 *   bun run db:migrate                 apply pending migrations, as the server does at boot
 *   bun run db:check                   PRAGMA quick_check — is the file structurally sound?
 *                                      plus denormalization drift (hasPoster, ratingValue)
 *   bun run db:vacuum                  rewrite the file to reclaim space, then PRAGMA optimize
 *   bun run db:backup [target.sqlite]  integrity check, then a consistent snapshot
 *                                      (default: <backups dir>/manual-<timestamp>.sqlite)
 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getTableName } from "drizzle-orm";
import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { findHasPosterDrift } from "@/repositories/metadata/poster-presence.writer";
import { findRatingValueDrift } from "@/repositories/metadata/rating-value.writer";
import { quickCheckProblems } from "./database-integrity.script";

const [command, target] = process.argv.slice(2);

function assertHealthy(): void {
	const problems = quickCheckProblems();
	if (problems.length > 0) {
		throw new Error(`Integrity check failed:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
	}
}

/** An uninitialized database has no tables to compare; a partially migrated one still gets checked. */
function hasMetadataTable(): boolean {
	const table = databaseFactory.sqlite
		.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(getTableName(schema.metadata));

	return table !== null;
}

async function assertNoPosterDrift(): Promise<void> {
	const drift = await findHasPosterDrift();
	if (drift.count > 0) {
		throw new Error(`hasPoster drift: ${drift.count} title(s) disagree with metadata_images (e.g. ${drift.ids.join(", ")})`);
	}
}

async function assertNoRatingValueDrift(): Promise<void> {
	const drift = await findRatingValueDrift();
	if (drift.count > 0) {
		throw new Error(`ratingValue drift: ${drift.count} title(s) disagree with metadata_ratings (e.g. ${drift.ids.join(", ")})`);
	}
}

try {
	switch (command ?? "") {
		case "migrate": {
			const { applied } = databaseFactory.migrate();
			console.log(`Database migrated (${applied} migrations applied in total).`);
			break;
		}
		case "check":
			assertHealthy();
			if (hasMetadataTable()) {
				await assertNoPosterDrift();
				await assertNoRatingValueDrift();
			}
			console.log("Database integrity check passed.");
			break;
		case "vacuum":
			assertHealthy();
			databaseFactory.sqlite.run("VACUUM");
			databaseFactory.sqlite.run("PRAGMA optimize");
			console.log("Database vacuumed.");
			break;
		case "backup": {
			assertHealthy();
			const destination = target ?? join(serverConfig.paths.backups, `manual-${new Date().toISOString().replaceAll(":", "-")}.sqlite`);
			await mkdir(dirname(destination), { recursive: true });
			await databaseFactory.backup(destination);
			console.log(`Backup written to ${destination}`);
			break;
		}
		default:
			console.error("Usage: database <migrate | check | vacuum | backup [target.sqlite]>");
			process.exitCode = 1;
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
} finally {
	databaseFactory.shutdown();
}
