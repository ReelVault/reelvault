import { afterEach, beforeEach, spyOn } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { clearUniversalSearchNamedCache } from "@/repositories/catalog/universal-search.reader";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profileSessionLocksRepository } from "@/repositories/users/profiles/profile-session-locks.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { clearCatalogFilterOptionsCache } from "@/services/catalog/catalog-filter-options.cache";
import { clearPluginStorageByteTotals } from "@/services/plugins/plugin-storage-quota.service";
import { clearNamedCaches } from "@/utils/cache/memory-cache/cache-registry.registry";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

/**
 * One migrated database template per test process: rebuilding every schema from
 * migrations before every test dominated file time. Each test still gets its own
 * fresh copy, so isolation is unchanged.
 */
let templatePath: string | undefined;

function databaseTemplatePath(): string {
	if (templatePath) return templatePath;
	const templateRoot = join(process.env.ROOT_DIR ?? tmpdir(), "test-db-template");
	mkdirSync(templateRoot, { recursive: true });
	templatePath = join(templateRoot, "template.sqlite");
	const template = new DatabaseFactory(templatePath);
	try {
		template.migrate();
		template.sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)");
	} finally {
		template.shutdown();
	}

	return templatePath;
}

/**
 * Gives every test in the calling file its own migrated SQLite database and routes the
 * shared `databaseFactory` to it. Call once at the top level of a test file; the
 * returned `client` reads the current test's database for seeding and assertions,
 * `db` is the same connection with the relation graph for `db.query.*` traversals,
 * `sqlite` is the raw handle for the statements the query builder cannot express,
 * and `statements`/`resetStatements` expose the factory's per-statement counter
 * when the file asked for `queryStats`.
 */
export function useTestDatabase(options: { queryStats?: boolean } = {}): {
	client: () => ReturnType<DatabaseFactory["getClient"]>;
	db: () => DatabaseFactory["db"];
	sqlite: () => DatabaseFactory["sqlite"];
	statements: () => number;
	resetStatements: () => void;
} {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	const current = (): DatabaseFactory => {
		if (!factory) throw new Error("The test database is only available inside a test");

		return factory;
	};

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-test-db-"));
		const databasePath = join(tempDir, "test.sqlite");
		copyFileSync(databaseTemplatePath(), databasePath);
		factory = new DatabaseFactory(databasePath, { queryStats: options.queryStats });
		// Policy, profile and preference caches are process-wide; a fresh database must not see the previous test's rows.
		profilePoliciesRepository.invalidate();
		profilePreferencesRepository.invalidateAll();
		profilesRepository.invalidateAllCached();
		profileSessionLocksRepository.invalidateAll();
		// Worker dashboard stats are process-wide and keyed "all"; a previous file's empty DB must not answer this one.
		workerJobRepository.clearStatsCache();
		// Plugin storage byte totals are process-wide per plugin id; a fresh DB starts at zero bytes.
		clearPluginStorageByteTotals();
		// The global catalog filter values are process-wide; a fresh DB must recompute them.
		clearCatalogFilterOptionsCache();
		// Universal-search named matches are process-wide per needle; a fresh DB must rescan them.
		clearUniversalSearchNamedCache();
		// Every named MemoryCache is process-wide too: clear them all through the
		// registry instead of listing each cache here. State that is not a
		// MemoryCache (the repositories above) stays manual and explicit.
		clearNamedCaches();
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => current().getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => current().transaction(callback, options)),
			// runWrite takes the same lock as a transaction, so it must land on the test factory too —
			// otherwise a queued write and a transaction serialize against different lock chains.
			spyOn(databaseFactory, "runWrite").mockImplementation((write) => current().runWrite(write)),
		];
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		// Close the factory before removing its directory, or its open connections
		// (main always, tx lazily) keep handles on files that are about to vanish.
		factory?.shutdown();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => current().getClient(),
		db: () => current().db,
		sqlite: () => current().sqlite,
		statements: () => current().getQueryStats().queryCount,
		resetStatements: () => current().resetQueryStats(),
	};
}
