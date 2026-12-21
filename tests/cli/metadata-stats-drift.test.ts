import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { insertMetadata } from "../../tests/helpers/rows.fixture";

/** `db:check` runs as a separate process, so each case gets its own migrated database. */
const REPO_ROOT = join(import.meta.dir, "..", "..");
const dataRoots: string[] = [];

afterAll(() => {
	for (const dir of dataRoots.splice(0)) removeTreeSync(dir);
});

async function prepareDatabase(summary: number[] | undefined): Promise<string> {
	const dataRoot = mkdtempSync(join(tmpdir(), "rv-cli-stats-"));
	dataRoots.push(dataRoot);
	const file = join(dataRoot, "cli.sqlite");
	const factory = new DatabaseFactory(file);
	factory.migrate();
	await insertMetadata(factory.getClient(), {
		id: "meta-low",
		stableKey: "meta-low",
		title: "Low confidence",
		type: "movie",
		releaseDate: "2020-01-01",
		matchScore: 0.5,
	});
	factory.shutdown();

	if (summary) {
		const sqlite = new Database(file);
		try {
			sqlite.run(
				`INSERT INTO catalog_metadata_stats (id, total_count, movies_count, tv_shows_count, low_confidence_count, missing_translation_count)
				 VALUES (1, ?, ?, ?, ?, ?)`,
				summary,
			);
		} finally {
			sqlite.close();
		}
	}

	return dataRoot;
}

async function check(dataRoot: string): Promise<{ exitCode: number; output: string }> {
	const proc = Bun.spawn(["bun", "run", "scripts/admin/database.script.ts", "check"], {
		cwd: REPO_ROOT,
		env: { ...process.env, ROOT_DIR: dataRoot, DB_FILE_NAME: "cli.sqlite" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);

	return { exitCode: await proc.exited, output: `${stdout}${stderr}` };
}

describe("db:check metadata statistics drift", () => {
	test("fails when the summary counters disagree with the catalog", async () => {
		const result = await check(await prepareDatabase([0, 0, 0, 0, 0]));

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("metadataStats drift: 3 counter(s)");
	});

	test("passes when the summary counters match the catalog", async () => {
		const result = await check(await prepareDatabase([1, 1, 0, 1, 0]));

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("integrity check passed");
	});
});
