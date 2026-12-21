import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { detectStalePathSettings } from "./stale-paths.service";

useTestDatabase();

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("detectStalePathSettings", () => {
	test("reports a stored absolute path override whose directory is missing after an installation move", async () => {
		const stale = "/old/install/data/backups";
		await systemSettingsRepository.setMany([{ key: "paths.backups", value: stale }]);

		const warnings = await detectStalePathSettings();

		expect(warnings).toEqual([expect.objectContaining({ key: "paths.backups", value: stale })]);
	});

	test("leaves an existing custom external path and the current default path unreported", async () => {
		const external = await mkdtemp(join(tmpdir(), "rv-existing-path-"));
		dirs.push(external);
		await systemSettingsRepository.setMany([
			{ key: "paths.backups", value: external },
			{ key: "paths.cache", value: join(external, "cache") },
		]);

		const warnings = await detectStalePathSettings();

		expect(warnings.map((warning) => warning.key)).toEqual(["paths.cache"]);
	});

	test("returns no warning when no path override is stored", async () => {
		expect(await detectStalePathSettings()).toEqual([]);
	});
});
