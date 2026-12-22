import { basename, dirname } from "node:path";

import { metric, printTable, suiteArgs, summarizeLatencies, task } from "benchkit";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { databaseRestoreService } from "@/services/admin/database/database-restore.service";

import { seedCatalog } from "./lib/seed.utils";

/**
 * Backup/restore lifecycle on a real seeded database: create (VACUUM INTO +
 * manifest + verify), list, and the read-only restore preview (validation +
 * fingerprint path). Restore itself swaps the live database and is not run here.
 */
export const meta = { description: "Database backup/restore lifecycle (create+verify, list, restore preview)" };

const args = suiteArgs();
const CREATE_ROUNDS = 3;

task("backup-restore: lifecycle", async () => {
	databaseFactory.migrate();
	seedCatalog(databaseFactory.sqlite, {
		rows: args.rows,
		profile: { id: "profile-1" },
		history: { profileId: "profile-1", everyNth: 4, duration: 600 },
	});

	const dbPath = databaseFactory.getClient().$client.filename;
	const rootDir = dirname(dbPath);
	const dbFileName = basename(dbPath);

	const createTimes: number[] = [];
	let newest = "";
	for (let index = 0; index < CREATE_ROUNDS; index++) {
		const startedAt = performance.now();
		const backup = await databaseBackupService.createBackup({ kind: "manual" });
		createTimes.push(performance.now() - startedAt);
		newest = backup.fileName;
	}

	const listStartedAt = performance.now();
	const backups = await databaseBackupService.listBackups();
	const listMs = performance.now() - listStartedAt;

	const previewStartedAt = performance.now();
	const preview = await databaseRestoreService.preview(newest, rootDir, dbFileName);
	const previewMs = performance.now() - previewStartedAt;

	const createStats = summarizeLatencies(createTimes);
	printTable(
		`Backup/restore (${args.rows} rows, ${CREATE_ROUNDS} creates)`,
		["phase", "p50", "max"],
		[
			["create+verify", `${createStats.p50Ms.toFixed(1)}ms`, `${createStats.maxMs.toFixed(1)}ms`],
			["list", `${listMs.toFixed(1)}ms`, "-"],
			["restore preview", `${previewMs.toFixed(1)}ms`, "-"],
		],
	);
	// `preview` throws on an invalid backup, so reaching this line means it validated.
	console.log(
		`[backup-restore] ${backups.length} backup(s) under ${serverConfig.paths.backups}; preview valid for ${preview.backup.fileName}`,
	);

	return {
		ok: true,
		data: {
			metrics: {
				"backup create p50 ms": metric(createStats.p50Ms, false),
				"backup create max ms": metric(createStats.maxMs, false),
				"backup list ms": metric(listMs, false),
				"restore preview ms": metric(previewMs, false),
				"backup count": metric(backups.length, true),
			},
		},
	};
});
