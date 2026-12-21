import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { asc, count, gt } from "drizzle-orm";

import { SERVER_VERSION } from "@/config/version.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { runDataMigrations } from "./data-migration.runner";
import type { DataMigration } from "./data-migration.types";

const db = useTestDatabase();

const root = mkdtempSync(join(tmpdir(), "reelvault-data-migration-"));
const activeStubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
});

afterAll(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	removeTreeSync(root);
});

interface FakeMigrationOptions {
	/** Batch index at which `runBatch` throws before copying anything, simulating a crash mid-step. */
	failOnBatch?: number | undefined;
	/** Copies only the first batch and then claims completion, so `verify` sees the short target. */
	stopAfterFirstBatch?: boolean | undefined;
}

/** A copy step shaped like a real one: offset batches over `genres`, idempotent upserts into `keywords`, count and duplicate checks in `verify`. */
function copyGenresToKeywordsMigration({ failOnBatch, stopAfterFirstBatch = false }: FakeMigrationOptions = {}): DataMigration {
	return {
		id: "copy-genres-to-keywords",
		batchSize: 2,
		async runBatch(tx, { batchIndex, batchSize }) {
			if (failOnBatch === batchIndex) throw new Error("simulated crash mid-batch");

			const rows = await tx
				.select()
				.from(schema.genres)
				.orderBy(asc(schema.genres.id))
				.limit(batchSize)
				.offset(batchIndex * batchSize);
			if (rows.length === 0) return { processed: 0, hasMore: false };

			await tx
				.insert(schema.keywords)
				.values(
					rows.map((row) => ({
						id: row.id,
						stableKey: row.stableKey,
						name: row.name,
						createdAt: row.createdAt,
						updatedAt: row.updatedAt,
					})),
				)
				.onConflictDoNothing();

			return { processed: rows.length, hasMore: !stopAfterFirstBatch && rows.length === batchSize };
		},
		async verify(tx) {
			const [source] = await tx.select({ value: count() }).from(schema.genres);
			const [target] = await tx.select({ value: count() }).from(schema.keywords);
			const duplicates = await tx
				.select({ name: schema.keywords.name })
				.from(schema.keywords)
				.groupBy(schema.keywords.name)
				.having(gt(count(), 1));
			if (source?.value !== target?.value || duplicates.length > 0) {
				throw new Error(`genre/keyword mismatch: source ${source?.value}, target ${target?.value}, duplicates ${duplicates.length}`);
			}
		},
	};
}

async function seedGenres(): Promise<void> {
	await db
		.client()
		.insert(schema.genres)
		.values([
			{ id: "genre-1", stableKey: "genre-1", name: "Action" },
			{ id: "genre-2", stableKey: "genre-2", name: "Comedy" },
			{ id: "genre-3", stableKey: "genre-3", name: "Drama" },
			{ id: "genre-4", stableKey: "genre-4", name: "Horror" },
			{ id: "genre-5", stableKey: "genre-5", name: "Western" },
		]);
}

function copiedKeywords(): Array<{ id: string; name: string }> {
	const rows = db.sqlite().query("SELECT id, name FROM keywords ORDER BY id").all() as Array<{ id: string; name: string }>;

	return rows;
}

function markerValues(): string[] {
	const rows = db
		.sqlite()
		.query("SELECT value FROM system_settings WHERE key = ?")
		.all("system.dataMigration.copy-genres-to-keywords") as Array<{ value: string }>;

	return rows.map((row) => row.value);
}

function sqliteFiles(dir: string): string[] {
	try {
		return readdirSync(dir).filter((name) => name.endsWith(".sqlite"));
	} catch {
		return [];
	}
}

/** The runner's snapshot is stubbed to a plain file write; its manifest sidecar is still written for real beside it. */
function stubBackupToWriteFile(): void {
	activeStubs.push(
		stubMethod(databaseFactory, "backup", async (path: string) => {
			await Bun.write(path, "pre-data-migration-backup");
		}),
		stubMethod(databaseFactory, "verifyBackup", () => Promise.resolve(true)),
	);
}

const ALL_GENRES_AS_KEYWORDS = [
	{ id: "genre-1", name: "Action" },
	{ id: "genre-2", name: "Comedy" },
	{ id: "genre-3", name: "Drama" },
	{ id: "genre-4", name: "Horror" },
	{ id: "genre-5", name: "Western" },
];

const FIRST_BATCH_GENRES_AS_KEYWORDS = [
	{ id: "genre-1", name: "Action" },
	{ id: "genre-2", name: "Comedy" },
];

describe("runDataMigrations", () => {
	test("copies every source row into the target and records the marker after verification", async () => {
		const backupsDir = join(root, "happy-backups");
		stubBackupToWriteFile();
		await seedGenres();

		const result = await runDataMigrations({ migrations: [copyGenresToKeywordsMigration()], backupsDir });

		expect(result.applied).toEqual(["copy-genres-to-keywords"]);
		expect(result.skipped).toEqual([]);
		expect(result.backupPath?.startsWith(join(backupsDir, "pre-data-migration-"))).toBe(true);
		expect(sqliteFiles(backupsDir)).toHaveLength(1);
		expect(copiedKeywords()).toEqual(ALL_GENRES_AS_KEYWORDS);
		expect(markerValues()).toEqual([SERVER_VERSION]);
	});

	test("resumes a step interrupted in a middle batch without duplicating copied rows", async () => {
		const backupsDir = join(root, "crash-backups");
		stubBackupToWriteFile();
		await seedGenres();

		await expect(runDataMigrations({ migrations: [copyGenresToKeywordsMigration({ failOnBatch: 1 })], backupsDir })).rejects.toMatchObject({
			category: "internal",
			code: "database.data_migration_failed",
		});
		expect(copiedKeywords()).toEqual(FIRST_BATCH_GENRES_AS_KEYWORDS);
		expect(markerValues()).toEqual([]);

		const result = await runDataMigrations({ migrations: [copyGenresToKeywordsMigration()], backupsDir });

		expect(result.applied).toEqual(["copy-genres-to-keywords"]);
		expect(copiedKeywords()).toEqual(ALL_GENRES_AS_KEYWORDS);
		expect(markerValues()).toEqual([SERVER_VERSION]);
	});

	test("leaves the marker unwritten when verification finds a count mismatch", async () => {
		const backupsDir = join(root, "verify-backups");
		stubBackupToWriteFile();
		await seedGenres();

		await expect(
			runDataMigrations({ migrations: [copyGenresToKeywordsMigration({ stopAfterFirstBatch: true })], backupsDir }),
		).rejects.toMatchObject({ category: "internal", code: "database.data_migration_verification_failed" });

		expect(copiedKeywords()).toEqual(FIRST_BATCH_GENRES_AS_KEYWORDS);
		expect(markerValues()).toEqual([]);
	});

	test("skips a completed step on the next boot without copying rows added later", async () => {
		const backupsDir = join(root, "skip-backups");
		stubBackupToWriteFile();
		await seedGenres();
		await runDataMigrations({ migrations: [copyGenresToKeywordsMigration()], backupsDir });
		await db.client().insert(schema.genres).values({ id: "genre-6", stableKey: "genre-6", name: "Noir" });

		const result = await runDataMigrations({ migrations: [copyGenresToKeywordsMigration()], backupsDir });

		expect(result.applied).toEqual([]);
		expect(result.skipped).toEqual(["copy-genres-to-keywords"]);
		expect(result.backupPath).toBeNull();
		expect(sqliteFiles(backupsDir)).toHaveLength(1);
		expect(copiedKeywords()).toEqual(ALL_GENRES_AS_KEYWORDS);
		expect(markerValues()).toEqual([SERVER_VERSION]);
	});

	test("refuses to run any batch when the pre-data-migration backup fails", async () => {
		const backupsDir = join(root, "backup-failure-backups");
		activeStubs.push(
			stubMethod(databaseFactory, "backup", () =>
				Promise.reject(new DomainError("internal", "disk full", { code: "database.backup_failed" })),
			),
		);
		await seedGenres();

		await expect(runDataMigrations({ migrations: [copyGenresToKeywordsMigration()], backupsDir })).rejects.toMatchObject({
			category: "internal",
			code: "database.backup_failed",
		});

		expect(copiedKeywords()).toEqual([]);
		expect(markerValues()).toEqual([]);
	});
});
